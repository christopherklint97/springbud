import type { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import {
	authenticate,
	type Device,
	listDevices,
	redeemPairingCode,
	revokeDevice,
} from "../auth/tokens.ts";
import {
	CONVERSATION_MODES,
	type ConversationMode,
	type Env,
	type TargetConfig,
} from "../config.ts";
import { log } from "../log.ts";
import { deleteAudio, saveAudio, sniffAudio } from "../notes/audio.ts";
import type { NoteEvents } from "../notes/events.ts";
import type { Pipeline } from "../notes/pipeline.ts";
import {
	getByIdempotencyKey,
	getNote,
	insertNote,
	listNotes,
	TransitionError,
	toView,
} from "../notes/store.ts";
import {
	effectiveMode,
	resetConversations,
	setModeOverride,
} from "../targets/conversation.ts";
import { targetView } from "../targets/index.ts";
import { RateLimiter } from "./ratelimit.ts";

export type AppDeps = {
	db: Database;
	env: Env;
	targets: TargetConfig[];
	pipeline: Pipeline;
	events: NoteEvents;
	webDir: string;
	version: string;
	now?: () => number;
};

type Ctx = {
	req: Request;
	url: URL;
	ip: string;
	server: Server<unknown> | null;
};

const CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self' data:",
	"connect-src 'self'",
	"media-src 'self' blob:",
	"manifest-src 'self'",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
	"Content-Security-Policy": CSP,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
	"Cross-Origin-Opener-Policy": "same-origin",
};

function json(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			...headers,
		},
	});
}

function problem(
	status: number,
	error: string,
	message: string,
	headers: Record<string, string> = {},
) {
	return json({ error, message }, status, headers);
}

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const LANGUAGES = new Set(["sv", "en"]);

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".webmanifest": "application/manifest+json",
	".json": "application/json",
	".ico": "image/x-icon",
};

export function createApp(d: AppDeps) {
	const now = d.now ?? Date.now;
	const pairLimiter = new RateLimiter(5, 15 * 60_000);
	const pairGlobal = new RateLimiter(30, 60 * 60_000);
	const authFailures = new RateLimiter(20, 15 * 60_000);

	// Static files of the web recorder: an allowlist read once, so no path ever reaches the disk.
	const webFiles = new Map<string, string>();
	if (existsSync(d.webDir)) {
		const walk = (dir: string, prefix: string) => {
			for (const ent of readdirSync(dir, { withFileTypes: true })) {
				if (ent.isDirectory())
					walk(join(dir, ent.name), `${prefix}${ent.name}/`);
				else webFiles.set(`/${prefix}${ent.name}`, join(dir, ent.name));
			}
		};
		walk(d.webDir, "");
	}

	function clientIp(req: Request, server: Server<unknown> | null): string {
		const peer = server?.requestIP(req)?.address ?? "unknown";
		// Behind the tunnel every connection comes from loopback; only then is the header trusted.
		const isLoopback =
			peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
		const cf = req.headers.get("cf-connecting-ip");
		if (isLoopback && cf) {
			// Group IPv6 by /64: one home connection rotates through many addresses.
			return cf.includes(":")
				? `${cf.split(":").slice(0, 4).join(":")}::/64`
				: cf;
		}
		return peer;
	}

	function requireDevice(ctx: Ctx): Device | Response {
		const key = `auth:${ctx.ip}`;
		if (!authFailures.allowed(key, now())) {
			return problem(
				429,
				"rate_limited",
				"Too many failed attempts. Try again later.",
				{
					"Retry-After": String(authFailures.retryAfterSeconds(key, now())),
				},
			);
		}
		const header = ctx.req.headers.get("authorization") ?? "";
		const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
		const device = token ? authenticate(d.db, token, now()) : null;
		if (!device) {
			authFailures.hit(key, now());
			log.warn("auth failed", { ip: ctx.ip, path: ctx.url.pathname });
			return problem(401, "unauthorized", "Pair this device first.");
		}
		return device;
	}

	async function pair(ctx: Ctx): Promise<Response> {
		const key = `pair:${ctx.ip}`;
		if (
			!pairLimiter.allowed(key, now()) ||
			!pairGlobal.allowed("pair", now())
		) {
			return problem(
				429,
				"rate_limited",
				"Too many pairing attempts. Try again later.",
				{
					"Retry-After": String(
						Math.max(pairLimiter.retryAfterSeconds(key, now()), 60),
					),
				},
			);
		}
		let body: { code?: unknown; name?: unknown };
		try {
			body = (await ctx.req.json()) as typeof body;
		} catch {
			return problem(400, "bad_request", "Expected JSON with a code.");
		}
		const code = typeof body.code === "string" ? body.code : "";
		const name = typeof body.name === "string" ? body.name : undefined;
		const res =
			code.length <= 32 ? redeemPairingCode(d.db, code, name, now()) : null;
		if (!res) {
			pairLimiter.hit(key, now());
			pairGlobal.hit("pair", now());
			log.warn("pairing failed", { ip: ctx.ip });
			return problem(
				400,
				"invalid_code",
				"The code is wrong, used or expired.",
			);
		}
		log.info("device paired", { device: res.device.id, name: res.device.name });
		return json(
			{
				token: res.token,
				device: { id: res.device.id, name: res.device.name },
			},
			201,
		);
	}

	async function createNote(ctx: Ctx, device: Device): Promise<Response> {
		const type = ctx.req.headers.get("content-type") ?? "";
		const fields: Record<string, string> = {};
		let audio: File | null = null;
		const declared = Number(ctx.req.headers.get("content-length") ?? 0);
		if (declared > d.env.MAX_AUDIO_BYTES + 256 * 1024) {
			return problem(413, "too_large", "The recording is too large.");
		}
		try {
			if (type.startsWith("multipart/form-data")) {
				const form = await ctx.req.formData();
				for (const [k, v] of form.entries()) {
					if (typeof v === "string") fields[k] = v;
					else if (k === "audio") audio = v as File;
				}
			} else if (type.startsWith("application/json")) {
				const body = (await ctx.req.json()) as Record<string, unknown>;
				for (const [k, v] of Object.entries(body))
					if (typeof v === "string") fields[k] = v;
			} else {
				return problem(
					415,
					"unsupported",
					"Send multipart/form-data (audio) or JSON (transcript).",
				);
			}
		} catch {
			return problem(400, "bad_request", "Could not read the request body.");
		}

		const idem =
			ctx.req.headers.get("idempotency-key") ?? fields.idempotencyKey ?? "";
		if (!IDEMPOTENCY_RE.test(idem)) {
			return problem(
				400,
				"bad_request",
				"An idempotency key (client UUID) is required.",
			);
		}
		const existing = getByIdempotencyKey(d.db, device.id, idem);
		if (existing) return json({ ...toView(existing), duplicate: true }, 200);

		const transcript = (fields.transcript ?? "").trim();
		if (transcript.length > 10_000)
			return problem(400, "bad_request", "The transcript is too long.");
		const language =
			fields.language && LANGUAGES.has(fields.language)
				? fields.language
				: null;
		const target = fields.target?.trim() || null;
		if (target && !d.targets.some((t) => t.id === target)) {
			return problem(
				400,
				"unknown_target",
				`No target "${target.slice(0, 40)}".`,
			);
		}
		const durationMs = Number(fields.durationMs ?? 0);
		if (durationMs > (d.env.MAX_AUDIO_SECONDS + 5) * 1000) {
			return problem(413, "too_long", "Recordings can be at most 2 minutes.");
		}
		if (!audio && !transcript)
			return problem(400, "bad_request", "Send audio or a transcript.");

		let audioPath: string | null = null;
		let audioMime: string | null = null;
		let audioBytes: number | null = null;
		if (audio) {
			if (audio.size > d.env.MAX_AUDIO_BYTES)
				return problem(413, "too_large", "The recording is too large.");
			const bytes = new Uint8Array(await audio.arrayBuffer());
			const kind = sniffAudio(bytes);
			if (!kind)
				return problem(
					415,
					"unsupported_audio",
					"Send AAC/m4a, WebM/Opus, Ogg, WAV or MP3.",
				);
			audioPath = await saveAudio(
				d.env.audioDir,
				crypto.randomUUID(),
				kind,
				bytes,
			);
			audioMime = kind.mime;
			audioBytes = bytes.length;
		}
		const { note, created } = insertNote(
			d.db,
			{
				deviceId: device.id,
				idempotencyKey: idem,
				audioPath,
				audioMime,
				audioBytes,
				clientTranscript: transcript || null,
				language,
				requestedTarget: target,
			},
			now(),
		);
		if (!created) {
			// Lost a race with a parallel retry of the same upload.
			deleteAudio(audioPath);
			return json({ ...toView(note), duplicate: true }, 200);
		}
		log.info("note received", {
			note: note.id,
			device: device.id,
			audioBytes,
			clientTranscript: Boolean(transcript),
		});
		d.events.publish(toView(note));
		d.pipeline.enqueue(note.id);
		return json({ ...toView(note), duplicate: false }, 202, {
			Location: `/v1/notes/${note.id}`,
		});
	}

	function events(ctx: Ctx): Response {
		ctx.server?.timeout(ctx.req, 0);
		const header = ctx.req.headers.get("authorization") ?? "";
		const token = header.slice(7).trim();
		const enc = new TextEncoder();
		let cleanup = () => {};
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				const send = (text: string) => {
					try {
						controller.enqueue(enc.encode(text));
					} catch {
						cleanup();
					}
				};
				// A revoked token ends the stream before anything else is sent on it.
				const close = () => {
					cleanup();
					try {
						controller.close();
					} catch {}
				};
				const valid = () => authenticate(d.db, token, now()) !== null;
				send("retry: 3000\n: connected\n\n");
				const unsubscribe = d.events.subscribe((note) => {
					if (!valid()) return close();
					send(`event: note\ndata: ${JSON.stringify(note)}\n\n`);
				});
				const beat = setInterval(() => {
					if (!valid()) return close();
					send(": ping\n\n");
				}, 15_000);
				cleanup = () => {
					clearInterval(beat);
					unsubscribe();
				};
				ctx.req.signal.addEventListener("abort", () => cleanup());
			},
			cancel() {
				cleanup();
			},
		});
		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Accel-Buffering": "no",
			},
		});
	}

	function staticFile(path: string): Response | null {
		const file = webFiles.get(
			path === "/" || path === "/pair" ? "/index.html" : path,
		);
		if (!file) return null;
		const ext = file.slice(file.lastIndexOf("."));
		const hashed = /-[a-z0-9]{6,}\.(js|css)$/.test(file);
		return new Response(Bun.file(file), {
			headers: {
				"Content-Type": MIME[ext] ?? "application/octet-stream",
				"Cache-Control": hashed
					? "public, max-age=31536000, immutable"
					: "no-cache",
			},
		});
	}

	async function routeRequest(ctx: Ctx): Promise<Response> {
		const { req, url } = ctx;
		const path = url.pathname;
		const method = req.method;

		if (path === "/healthz") return json({ ok: true, version: d.version });
		if (path === "/v1/pair" && method === "POST") return pair(ctx);

		if (path.startsWith("/v1/")) {
			const device = requireDevice(ctx);
			if (device instanceof Response) return device;

			if (path === "/v1/me" && method === "GET") return json({ device });
			if (path === "/v1/events" && method === "GET") return events(ctx);

			if (path === "/v1/notes" && method === "POST")
				return createNote(ctx, device);
			if (path === "/v1/notes" && method === "GET") {
				const sinceRaw = url.searchParams.get("since");
				const since = sinceRaw
					? /^\d+$/.test(sinceRaw)
						? Number(sinceRaw)
						: Date.parse(sinceRaw)
					: 0;
				if (Number.isNaN(since))
					return problem(400, "bad_request", "since: ISO time or ms");
				const limit = Math.min(
					Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1),
					200,
				);
				return json({
					notes: listNotes(d.db, since, limit).map(toView),
					now: new Date(now()).toISOString(),
				});
			}
			const m = path.match(
				/^\/v1\/notes\/([0-9a-f-]{36})(?:\/(approve|reject|retry))?$/,
			);
			if (m) {
				const id = m[1] as string;
				const action = m[2];
				if (!getNote(d.db, id))
					return problem(404, "not_found", "No such note.");
				if (!action && method === "GET")
					return json(
						toView(
							getNote(d.db, id) as NonNullable<ReturnType<typeof getNote>>,
						),
					);
				if (action && method === "POST") {
					try {
						const note =
							action === "approve"
								? d.pipeline.approve(id)
								: action === "reject"
									? d.pipeline.reject(id)
									: d.pipeline.retry(id);
						log.info(`note ${action}`, { note: id, device: device.id });
						return json(toView(note), 202);
					} catch (err) {
						if (err instanceof TransitionError) {
							return problem(
								409,
								"conflict",
								`The note is ${err.actual ?? "gone"}.`,
							);
						}
						return problem(409, "conflict", (err as Error).message);
					}
				}
			}

			if (path === "/v1/targets" && method === "GET") {
				return json({
					targets: d.targets.map((t) => targetView(t, effectiveMode(d.db, t))),
					modes: CONVERSATION_MODES,
				});
			}
			const tm = path.match(
				/^\/v1\/targets\/([a-z][a-z0-9_]{0,31})\/(mode|reset)$/,
			);
			if (tm && method === "POST") {
				const target = d.targets.find((t) => t.id === tm[1]);
				if (!target) return problem(404, "not_found", "No such target.");
				if (tm[2] === "reset") {
					resetConversations(d.db, target.id);
					return json({ ok: true });
				}
				let body: { mode?: unknown } = {};
				try {
					body = (await req.json()) as typeof body;
				} catch {}
				if (!(CONVERSATION_MODES as readonly unknown[]).includes(body.mode)) {
					return problem(
						400,
						"bad_request",
						`mode: one of ${CONVERSATION_MODES.join(", ")}`,
					);
				}
				setModeOverride(d.db, target.id, body.mode as ConversationMode);
				return json(targetView(target, body.mode as string));
			}

			if (path === "/v1/devices" && method === "GET") {
				return json({ devices: listDevices(d.db), current: device.id });
			}
			const dm = path.match(/^\/v1\/devices\/([0-9a-f-]{36})$/);
			if (dm && method === "DELETE") {
				const revoked = revokeDevice(d.db, dm[1] as string, now());
				if (!revoked)
					return problem(404, "not_found", "No such active device.");
				log.info("device revoked", { device: revoked.id, by: device.id });
				return json({ revoked: revoked.id });
			}
			return problem(404, "not_found", "No such endpoint.");
		}

		if (method === "GET" || method === "HEAD") {
			const res = staticFile(path);
			if (res) return res;
		}
		return problem(404, "not_found", "Not found.");
	}

	return {
		async fetch(
			req: Request,
			server: Server<unknown> | null = null,
		): Promise<Response> {
			const url = new URL(req.url);
			const ctx: Ctx = { req, url, ip: clientIp(req, server), server };
			let res: Response;
			try {
				res = await routeRequest(ctx);
			} catch (err) {
				log.error("request failed", {
					path: url.pathname,
					error: (err as Error).message,
				});
				res = problem(500, "internal", "Something went wrong.");
			}
			for (const [k, v] of Object.entries(SECURITY_HEADERS))
				res.headers.set(k, v);
			if (d.env.PUBLIC_URL.startsWith("https://")) {
				res.headers.set("Strict-Transport-Security", "max-age=31536000");
			}
			return res;
		},
	};
}
