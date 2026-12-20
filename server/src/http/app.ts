import type { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import type { SecretBox } from "../apps/crypto.ts";
import {
	AppError,
	type AppGateway,
	type ConnectResult,
	type FlowOutcome,
	flowCookieName,
	RETURN_MODES,
	type ReturnMode,
} from "../apps/gateway.ts";
import {
	addInvite,
	approveAccessRequest,
	consumeEmailCode,
	createEmailCode,
	denyAccessRequest,
	EmailError,
	emailKey,
	isInvited,
	listAccessRequests,
	listInvites,
	nameFromEmail,
	normalizeEmail,
	parseEmail,
	recordAccessRequest,
	removeInvite,
	setUserEmail,
	userIdByEmail,
	validEmail,
} from "../auth/email.ts";
import {
	authenticate,
	createDevice,
	createPairingCode,
	redeemPairingCode,
	type Session,
} from "../auth/tokens.ts";
import {
	CONVERSATION_MODES,
	type ConversationMode,
	type Env,
	normalizeIp,
	type TargetConfig,
} from "../config.ts";
import {
	AGENT_PROVIDERS,
	type AgentConnections,
	type AgentProvider,
} from "../connections/agents.ts";
import { codeMail, type Mailer, sendInBackground } from "../email/mailer.ts";
import { log } from "../log.ts";
import { deleteAudio, saveAudio, sniffAudio } from "../notes/audio.ts";
import type { NoteEvents } from "../notes/events.ts";
import type { Pipeline } from "../notes/pipeline.ts";
import { getNote, TransitionError, toView } from "../notes/store.ts";
import type { Notifier } from "../notify/index.ts";
import { targetView } from "../targets/index.ts";
import {
	MAX_OVERRIDE_BYTES,
	McpConfigError,
	parseMcpOverride,
} from "../targets/mcp.ts";
import type { UnixAccounts } from "../users/accounts.ts";
import {
	countNote,
	limitsFor,
	overQuota,
	today,
	UserData,
} from "../users/data.ts";
import { addUser, removeUser } from "../users/lifecycle.ts";
import {
	getUser,
	listUsers,
	ONBOARDING_STEPS,
	renameUser,
	setUserAdmin,
	setUserDisabled,
	setUserLimits,
	setUserProfile,
	type User,
	UserError,
	userView,
} from "../users/store.ts";
import {
	confirmPage,
	donePage,
	failPage,
	PAGE_CSS,
	type PageLang,
	pageLang,
} from "./oauth-pages.ts";
import { RateLimiter } from "./ratelimit.ts";

export type AppDeps = {
	db: Database;
	env: Env;
	targets: TargetConfig[];
	pipeline: Pipeline;
	events: NoteEvents;
	webDir: string;
	version: string;
	/** Each user's agent account (CLI runs and sign-ins run as it). */
	accounts: UnixAccounts;
	/** The agent CLIs' sign-in relay, per user. */
	agents?: AgentConnections;
	/** Connected apps, per user. */
	apps?: AppGateway;
	/** SECRETS_KEY: seals each user's own MCP servers. */
	box?: SecretBox | null;
	/** Sends sign-in codes; null or absent: email sign-in is off. */
	mailer?: Mailer | null;
	/** Pushes to admins (a new access request). */
	notifier?: Notifier;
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
const APNS_TOKEN_RE = /^[0-9A-Fa-f]{64,200}$/;
// A reverse-DNS bundle id (the APNs topic), at most 200 characters.
const BUNDLE_ID_RE = /^(?=.{3,200}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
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
	// New devices minted by a paired device (a watch through its phone), per user.
	const companionLimiter = new RateLimiter(10, 60 * 60_000);
	// Email sign-in: codes asked for per IP, per address and in total; wrong codes per IP; codes
	// to confirm a new address per user; admin pushes about new access requests.
	const emailIpLimiter = new RateLimiter(10, 15 * 60_000);
	const emailAddressLimiter = new RateLimiter(5, 60 * 60_000);
	const emailGlobal = new RateLimiter(200, 60 * 60_000);
	const codeFailures = new RateLimiter(20, 15 * 60_000);
	const verifyLimiter = new RateLimiter(5, 60 * 60_000);
	const requestAlerts = new RateLimiter(10, 60 * 60_000);
	const testPushLimiter = new RateLimiter(5, 15 * 60_000);

	/** What PATCH /v1/me answers: the user's own profile and setup state. */
	const profile = (u: User) => ({
		name: u.name,
		ntfyUrl: u.ntfy_url,
		language: u.language,
		onboarding: {
			step: u.onboarding_step,
			steps: ONBOARDING_STEPS,
			done: u.onboarded_at !== null,
		},
	});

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
		const peer = normalizeIp(server?.requestIP(req)?.address ?? "unknown");
		// Behind the tunnel every connection comes from the local proxy (loopback, or the Docker
		// network's gateway for a published port); only then is the header trusted.
		const cf = req.headers.get("cf-connecting-ip");
		if (cf && d.env.trustedProxies.has(peer)) {
			// Group IPv6 by /64: one home connection rotates through many addresses.
			return cf.includes(":")
				? `${cf.split(":").slice(0, 4).join(":")}::/64`
				: cf;
		}
		return peer;
	}

	/** The device and user of the bearer token; every /v1 route below works as that user. */
	function requireSession(ctx: Ctx): Session | Response {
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
		const session = token ? authenticate(d.db, token, now()) : null;
		if (!session) {
			authFailures.hit(key, now());
			log.warn("auth failed", { ip: ctx.ip, path: ctx.url.pathname });
			return problem(401, "unauthorized", "Pair this device first.");
		}
		return session;
	}

	function forbidden(): Response {
		return problem(403, "forbidden", "Only an admin can do this.");
	}

	const isAdmin = (s: Session) => s.user.is_admin === 1;

	async function readJson(req: Request): Promise<Record<string, unknown>> {
		try {
			const body = await req.json();
			return body && typeof body === "object"
				? (body as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	}

	/**
	 * /v1/targets/:id/mcp: the user's own MCP servers for a Claude Code target, on top of the
	 * target's mcpConfig file. Only the user's own: admins have no access to anyone else's.
	 */
	async function mcpRoute(
		ctx: Ctx,
		data: UserData,
		targetId: string,
	): Promise<Response> {
		const { req } = ctx;
		const target = d.targets.find((t) => t.id === targetId);
		if (target?.kind !== "claude_code")
			return problem(404, "not_found", "No such Claude Code target.");
		const box = d.box ?? null;
		try {
			if (req.method === "GET")
				return json({
					hasDefault: Boolean(target.mcpConfig),
					override: data.mcpOverride(box, target.id),
				});
			if (req.method === "DELETE") {
				data.clearMcpOverride(target.id);
				return json({ hasDefault: Boolean(target.mcpConfig), override: null });
			}
			if (req.method !== "PUT")
				return problem(405, "method_not_allowed", "GET, PUT or DELETE.");
			if (!box)
				throw new McpConfigError(
					"Your own MCP servers need SECRETS_KEY in the server's environment.",
					409,
				);
			const text = await req.text();
			if (Buffer.byteLength(text) > 4 * MAX_OVERRIDE_BYTES)
				return problem(413, "too_large", "The MCP config is too large.");
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				return problem(400, "bad_request", "The MCP config is not JSON.");
			}
			const config = parseMcpOverride(body);
			data.setMcpOverride(box, target.id, config, now());
			log.info("mcp override saved", {
				user: data.id,
				target: target.id,
				servers: Object.keys(config.mcpServers).length,
			});
			return json({ hasDefault: Boolean(target.mcpConfig), override: config });
		} catch (err) {
			if (err instanceof McpConfigError)
				return problem(
					err.status,
					err.status === 409 ? "conflict" : "bad_request",
					err.message,
				);
			throw err;
		}
	}

	/**
	 * /v1/connections/agents…: the CLIs' own sign-in, relayed. Each user signs in to their own
	 * accounts, as their own agent account, and only sees their own sign-ins.
	 */
	async function agentRoutes(
		ctx: Ctx,
		session: Session,
	): Promise<Response | null> {
		const { url, req } = ctx;
		const path = url.pathname;
		if (!path.startsWith("/v1/connections/agents")) return null;
		const { device, user } = session;
		const agents = d.agents;
		if (!agents) return problem(503, "unavailable", "Agent sign-in is off.");
		const account = d.accounts.account(user.id);
		if (path === "/v1/connections/agents" && req.method === "GET") {
			const list = await Promise.all(
				AGENT_PROVIDERS.map(async (p) => ({
					...(await agents.status(account, p)),
					login: agents.current(user.id, p),
				})),
			);
			return json({ agents: list });
		}
		const m = path.match(
			/^\/v1\/connections\/agents\/(claude|codex)\/(login|login\/code|logout|status)$/,
		);
		if (!m) return problem(404, "not_found", "No such endpoint.");
		const provider = m[1] as AgentProvider;
		const action = m[2];
		if (action === "status" && req.method === "GET")
			return json({
				...(await agents.status(account, provider)),
				login: agents.current(user.id, provider),
			});
		if (action === "login" && req.method === "GET")
			return json({ login: agents.current(user.id, provider) });
		if (action === "login" && req.method === "POST") {
			const body = await readJson(req);
			const method = body.method === "console" ? "console" : "subscription";
			log.info("agent sign-in requested", {
				provider,
				device: device.id,
				user: user.id,
			});
			try {
				return json({ login: agents.start(account, provider, method) }, 202);
			} catch (err) {
				return problem(503, "unavailable", (err as Error).message);
			}
		}
		if (action === "login" && req.method === "DELETE")
			return json({ login: agents.cancel(user.id, provider) });
		if (action === "login/code" && req.method === "POST") {
			const body = await readJson(req);
			try {
				// The code goes to the CLI's stdin and nowhere else (not logged, not stored).
				return json(
					{ login: agents.submitCode(user.id, provider, body.code) },
					202,
				);
			} catch (err) {
				return problem(409, "conflict", (err as Error).message);
			}
		}
		if (action === "logout" && req.method === "POST") {
			log.info("agent sign-out requested", {
				provider,
				device: device.id,
				user: user.id,
			});
			return json(await agents.logout(account, provider));
		}
		return problem(405, "method_not_allowed", "Method not allowed.");
	}

	/**
	 * The answer to an add or connect. A web OAuth sign-in sets a cookie on this browser: a callback
	 * that brings it back completes at once; one without it asks for a confirmation first. `flow`
	 * is what the device polls (GET /v1/oauth/flows/:id) until the sign-in is done.
	 */
	function connectResponse(res: ConnectResult, status: number): Response {
		const headers: Record<string, string> = {};
		if (res.cookie) {
			const secure = d.env.PUBLIC_URL.startsWith("https://") ? "; Secure" : "";
			headers["Set-Cookie"] =
				`${res.cookie.name}=${res.cookie.value}; Path=/oauth/callback; Max-Age=${res.cookie.maxAgeSeconds}; HttpOnly; SameSite=Lax${secure}`;
		}
		return json(
			{ app: res.app, authorizeUrl: res.authorizeUrl, flow: res.flow ?? null },
			status,
			headers,
		);
	}

	/** /v1/apps…: the user's own connected apps (remote MCP servers). */
	async function appRoutes(
		ctx: Ctx,
		session: Session,
	): Promise<Response | null> {
		const { url, req } = ctx;
		const path = url.pathname;
		if (path !== "/v1/apps" && !path.startsWith("/v1/apps/")) return null;
		const { device, user } = session;
		const gateway = d.apps;
		if (!gateway?.enabled)
			return problem(
				503,
				"unavailable",
				"Connected apps are off: set SECRETS_KEY on the server.",
			);
		const apps = gateway.forUser(user.id);
		/** Who a sign-in is bound to, and (native apps) where it reports back to. */
		const bindingOf = (body: Record<string, unknown>) => {
			const mode = body.returnMode ?? "web";
			if (!RETURN_MODES.includes(mode as ReturnMode))
				throw new AppError('returnMode: "web" or "native"');
			return { deviceId: device.id, returnMode: mode as ReturnMode };
		};
		try {
			if (path === "/v1/apps" && req.method === "GET")
				return json({
					apps: apps.list(),
					consumers: gateway.consumers(),
					redirectUri: gateway.redirectUri,
				});
			if (path === "/v1/apps/presets" && req.method === "GET")
				return json({ presets: apps.presets() });
			if (path === "/v1/apps" && req.method === "POST") {
				const body = await readJson(req);
				const str = (v: unknown) => (typeof v === "string" ? v : undefined);
				log.info("app add requested", { device: device.id, user: user.id });
				// A pasted token goes to the gateway (encrypted at rest) and nowhere else.
				const res = await apps.add(
					{
						preset: str(body.preset),
						url: str(body.url),
						name: str(body.name),
						token: str(body.token),
					},
					bindingOf(body),
				);
				return connectResponse(res, 201);
			}
			const m = path.match(
				/^\/v1\/apps\/([a-z][a-z0-9_]{0,31})(?:\/(connect|refresh|permissions))?$/,
			);
			if (!m) return problem(404, "not_found", "No such endpoint.");
			const id = m[1] as string;
			const action = m[2];
			if (!action && req.method === "GET") {
				const app = apps.get(id);
				return app ? json({ app }) : problem(404, "not_found", "No such app.");
			}
			if (!action && req.method === "DELETE") {
				log.info("app remove requested", {
					app: id,
					device: device.id,
					user: user.id,
				});
				return apps.remove(id)
					? json({ removed: true })
					: problem(404, "not_found", "No such app.");
			}
			if (action === "connect" && req.method === "POST") {
				const body = await readJson(req);
				return connectResponse(
					await apps.connect(
						id,
						typeof body.token === "string" ? body.token : undefined,
						bindingOf(body),
					),
					200,
				);
			}
			if (action === "refresh" && req.method === "POST")
				return json({ app: await apps.refreshTools(id) });
			if (action === "permissions" && req.method === "PUT") {
				const body = await readJson(req);
				const consumer = typeof body.consumer === "string" ? body.consumer : "";
				const tools =
					body.tools === "*"
						? "*"
						: Array.isArray(body.tools)
							? body.tools.filter((t): t is string => typeof t === "string")
							: null;
				if (!tools)
					return problem(400, "bad_request", 'tools: a list of names or "*"');
				return json({ app: apps.setPermission(id, consumer, tools) });
			}
			return problem(405, "method_not_allowed", "Method not allowed.");
		} catch (err) {
			if (err instanceof AppError)
				return problem(err.status, "app_error", err.message);
			throw err;
		}
	}

	/** What the admin sees about a user: status only, never notes, transcripts or secrets. */
	async function adminUserView(id: number, withAgents: boolean) {
		const u = getUser(d.db, id);
		if (!u) return null;
		const data = new UserData(d.db, u);
		const account = d.accounts.account(u.id);
		return {
			...userView(u),
			devices: data.devices().filter((x) => x.revoked_at === null).length,
			usage: data.usage(today(d.env, now())),
			effectiveLimits: limitsFor(u, d.env),
			apps: d.apps?.enabled === true ? d.apps.forUser(u.id).statuses() : [],
			agents:
				withAgents && d.agents
					? await Promise.all(
							AGENT_PROVIDERS.map(async (p) => {
								const st = await (d.agents as AgentConnections).status(
									account,
									p,
								);
								return { provider: p, connected: st.connected };
							}),
						)
					: null,
		};
	}

	/** /v1/users…: household members. Admin only. */
	async function userRoutes(
		ctx: Ctx,
		session: Session,
	): Promise<Response | null> {
		const { url, req } = ctx;
		const path = url.pathname;
		if (path !== "/v1/users" && !path.startsWith("/v1/users/")) return null;
		if (!isAdmin(session)) return forbidden();
		const by = { by: session.user.id };
		try {
			if (path === "/v1/users" && req.method === "GET") {
				const users = await Promise.all(
					listUsers(d.db).map((u) => adminUserView(u.id, false)),
				);
				return json({ users });
			}
			if (path === "/v1/users" && req.method === "POST") {
				const body = await readJson(req);
				const u = await addUser(d.db, d.accounts, String(body.name ?? ""), {
					admin: body.isAdmin === true,
					now: now(),
				});
				log.info("user added", { user: u.id, ...by });
				return json({ user: await adminUserView(u.id, false) }, 201);
			}
			const m = path.match(/^\/v1\/users\/(\d{1,4})(?:\/(pairing|status))?$/);
			if (!m) return problem(404, "not_found", "No such endpoint.");
			const id = Number(m[1]);
			const action = m[2];
			if (!getUser(d.db, id)) return problem(404, "not_found", "No such user.");
			if (!action && req.method === "GET")
				return json({ user: await adminUserView(id, false) });
			if (action === "status" && req.method === "GET")
				return json({ user: await adminUserView(id, true) });
			if (action === "pairing" && req.method === "POST") {
				const body = await readJson(req);
				const name =
					typeof body.name === "string" && body.name.trim()
						? body.name.trim()
						: "Device";
				const { code, expiresAt } = createPairingCode(
					d.db,
					id,
					name,
					d.env.PAIRING_CODE_TTL_MINUTES,
					now(),
				);
				log.info("pairing code created", { user: id, ...by });
				return json(
					{
						code,
						link: `${d.env.PUBLIC_URL}/pair#code=${code}`,
						expiresAt: new Date(expiresAt).toISOString(),
					},
					201,
				);
			}
			if (!action && req.method === "PATCH") {
				const body = await readJson(req);
				if (body.name !== undefined) renameUser(d.db, id, String(body.name));
				if (typeof body.isAdmin === "boolean")
					setUserAdmin(d.db, id, body.isAdmin);
				if (typeof body.disabled === "boolean") {
					if (body.disabled && id === session.user.id)
						throw new UserError("You cannot disable yourself.", 409);
					setUserDisabled(d.db, id, body.disabled, now());
					if (body.disabled) d.agents?.stopUser(id);
				}
				const num = (v: unknown) =>
					v === null ? null : typeof v === "number" ? v : Number.NaN;
				if (
					body.dailyNotes !== undefined ||
					body.dailySpendUsd !== undefined ||
					body.ntfyUrl !== undefined
				)
					setUserLimits(
						d.db,
						id,
						{
							dailyNotes:
								body.dailyNotes === undefined
									? undefined
									: num(body.dailyNotes),
							dailySpendUsd:
								body.dailySpendUsd === undefined
									? undefined
									: num(body.dailySpendUsd),
							ntfyUrl:
								body.ntfyUrl === undefined
									? undefined
									: body.ntfyUrl === null || body.ntfyUrl === ""
										? null
										: String(body.ntfyUrl),
						},
						d.env.NTFY_URL,
					);
				log.info("user changed", {
					user: id,
					fields: Object.keys(body).slice(0, 8).join(","),
					...by,
				});
				return json({ user: await adminUserView(id, false) });
			}
			if (!action && req.method === "DELETE") {
				const body = await readJson(req);
				const u = getUser(d.db, id);
				if (id === session.user.id)
					throw new UserError("You cannot delete yourself.", 409);
				// The admin types the user's name to confirm.
				if (
					typeof body.confirm !== "string" ||
					body.confirm.toLocaleLowerCase() !== u?.name.toLocaleLowerCase()
				)
					return problem(
						400,
						"confirm",
						"Type the user's name to confirm the deletion.",
					);
				d.agents?.stopUser(id);
				d.apps?.forgetUser(id);
				await removeUser(d.db, d.accounts, id);
				log.info("user removed", { user: id, ...by });
				return json({ deleted: id });
			}
			return problem(405, "method_not_allowed", "Method not allowed.");
		} catch (err) {
			if (err instanceof UserError)
				return problem(err.status, "user_error", err.message);
			if (err instanceof Error && err.message === "No such active user.")
				return problem(409, "user_error", "The user is disabled.");
			throw err;
		}
	}

	/** A cookie of the request, or null. */
	function cookie(req: Request, name: string): string | null {
		for (const part of (req.headers.get("cookie") ?? "").split(";")) {
			const i = part.indexOf("=");
			if (i > 0 && part.slice(0, i).trim() === name)
				return part.slice(i + 1).trim() || null;
		}
		return null;
	}

	const clearFlowCookie = (name: string) =>
		`${name}=; Path=/oauth/callback; Max-Age=0; HttpOnly; SameSite=Lax`;

	/**
	 * Turns a sign-in's outcome into a page or redirect. Native sign-ins go back to the configured
	 * return URL (flow id and status only). Web sign-ins that came back to the starting browser
	 * return to the web UI as before; the others get a page that says how it ended.
	 */
	function flowAnswer(
		out: FlowOutcome,
		lang: PageLang,
		o: { inBrowser: boolean; redirectStatus: 302 | 303; cookie?: string },
	): Response {
		const gateway = d.apps as AppGateway;
		const extra: Record<string, string> = o.cookie
			? { "Set-Cookie": clearFlowCookie(o.cookie) }
			: {};
		const redirect = (location: string) =>
			new Response(null, {
				status: o.redirectStatus,
				headers: { Location: location, "Cache-Control": "no-store", ...extra },
			});
		const withExtra = (res: Response) => {
			for (const [k, v] of Object.entries(extra)) res.headers.set(k, v);
			return res;
		};
		if (out.kind === "confirm")
			return withExtra(
				confirmPage(lang, {
					flowId: out.flow.id,
					token: out.token,
					appName: out.appName,
					userName: out.userName,
					deviceName: out.deviceName,
					matchCode: out.matchCode,
					formTargets:
						out.flow.returnMode === "native" ? [gateway.returnSource] : [],
				}),
			);
		// A wrong confirmation token is not an answer from the app's side: no redirect.
		const native =
			out.flow?.returnMode === "native" &&
			!(out.kind === "failed" && out.reason === "token");
		if (native && out.flow)
			return redirect(
				gateway.returnUrl(
					out.flow.id,
					out.kind === "connected" ? "connected" : "failed",
				),
			);
		if (o.inBrowser) {
			const app = out.flow?.appId;
			const result =
				out.kind === "connected"
					? "connected"
					: out.reason === "denied"
						? "denied"
						: "error";
			const params = new URLSearchParams(
				app && result !== "error" ? { app, result } : { result },
			);
			return redirect(`/?${params}#connections`);
		}
		if (out.kind === "connected")
			return withExtra(donePage(lang, out.flow.appName));
		return withExtra(failPage(lang, out.reason));
	}

	/**
	 * The OAuth redirect back from an app's provider. Bound to the flow by its state, and to the
	 * device and user that started it; the starting browser (cookie) completes at once, any other
	 * browser context gets a confirmation page first (see AppGateway.callback).
	 */
	async function oauthCallback(ctx: Ctx): Promise<Response> {
		const q = ctx.url.searchParams;
		const lang = pageLang(ctx.req.headers.get("accept-language"));
		const state = q.get("state") ?? "";
		if (!d.apps?.enabled || !state || state.length > 200)
			return failPage(lang, "unknown");
		const name = flowCookieName(state);
		const browser = cookie(ctx.req, name);
		const error = q.get("error");
		const code = q.get("code");
		if (error === null && (!code || code.length > 4096))
			return failPage(lang, "unknown");
		const out = await d.apps.callback({
			state,
			code,
			error: error === null ? null : error.slice(0, 200),
			browser,
		});
		return flowAnswer(out, lang, {
			inBrowser: browser !== null,
			redirectStatus: 302,
			cookie: name,
		});
	}

	/** The confirmation page's POST (a form: flow id, one-time token, connect or cancel). */
	async function oauthConfirm(ctx: Ctx): Promise<Response> {
		const lang = pageLang(ctx.req.headers.get("accept-language"));
		if (!d.apps?.enabled) return failPage(lang, "unknown");
		// Only this site's own page posts here. Browsers send "null" under Referrer-Policy:
		// no-referrer; anything else from another origin is refused.
		const origin = ctx.req.headers.get("origin");
		if (
			origin &&
			origin !== "null" &&
			origin !== new URL(d.env.PUBLIC_URL).origin
		)
			return failPage(lang, "token");
		const type = ctx.req.headers.get("content-type") ?? "";
		if (!type.startsWith("application/x-www-form-urlencoded"))
			return failPage(lang, "token");
		const text = await ctx.req.text();
		if (text.length > 2048) return failPage(lang, "token");
		const form = new URLSearchParams(text);
		const out = await d.apps.confirm({
			flowId: (form.get("flow") ?? "").slice(0, 200),
			token: (form.get("token") ?? "").slice(0, 200),
			cancel: form.get("action") === "cancel",
		});
		return flowAnswer(out, lang, { inBrowser: false, redirectStatus: 303 });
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
		log.info("device paired", {
			device: res.device.id,
			name: res.device.name,
			user: res.user.id,
		});
		return json(
			{
				token: res.token,
				device: { id: res.device.id, name: res.device.name },
				user: { id: res.user.id, name: res.user.name },
				isAdmin: res.user.is_admin === 1,
			},
			201,
		);
	}

	function signInLang(v: unknown): "sv" | "en" {
		return v === "sv" ? "sv" : "en";
	}

	const rateLimited = (message: string, retryAfter: number) =>
		problem(429, "rate_limited", message, {
			"Retry-After": String(Math.max(retryAfter, 60)),
		});

	/** Admins are told (on their own push channel) that someone asked for access. */
	function alertAdmins(): void {
		if (!d.notifier || !requestAlerts.hit("request", now())) return;
		const admins = listUsers(d.db).filter(
			(u) => u.is_admin === 1 && u.disabled_at === null,
		);
		for (const lang of ["sv", "en"] as const) {
			const to = admins.filter(
				(u) => (u.language === "sv") === (lang === "sv"),
			);
			if (!to.length) continue;
			void d.notifier.alert(
				lang === "sv"
					? {
							title: "Springbud: förfrågan",
							message:
								"Någon bad om tillgång. Öppna Hushållet i Springbud för att godkänna eller neka.",
							path: "/#household",
						}
					: {
							title: "Springbud: access request",
							message:
								"Someone asked for access. Open Household in Springbud to approve or deny.",
							path: "/#household",
						},
				to,
			);
		}
	}

	/**
	 * POST /v1/signin/email: the first step of signing in by email. The answer is the same for an
	 * invited, a registered, a waiting and an unknown address, and does not wait for the email:
	 * an invited or registered (active) address gets a code; any other becomes an access request
	 * for the admins. Rate limits count every call the same way, whatever the address.
	 */
	async function signInStart(ctx: Ctx): Promise<Response> {
		const mailer = d.mailer;
		if (!mailer)
			return problem(
				503,
				"unavailable",
				"Email sign-in is not set up on this server. Use a pairing code.",
			);
		const body = await readJson(ctx.req);
		const email = normalizeEmail(body.email);
		const ipKey = `email-ip:${ctx.ip}`;
		if (!emailIpLimiter.allowed(ipKey, now()))
			return rateLimited(
				"Too many attempts. Try again later.",
				emailIpLimiter.retryAfterSeconds(ipKey, now()),
			);
		emailIpLimiter.hit(ipKey, now());
		if (!validEmail(email))
			return problem(400, "bad_email", "Enter a valid email address.");
		const addrKey = `email:${emailKey(email)}`;
		if (
			!emailAddressLimiter.allowed(addrKey, now()) ||
			!emailGlobal.allowed("email", now())
		)
			return rateLimited(
				"Too many attempts. Try again later.",
				emailAddressLimiter.retryAfterSeconds(addrKey, now()),
			);
		emailAddressLimiter.hit(addrKey, now());
		emailGlobal.hit("email", now());

		const lang = signInLang(body.lang);
		const userId = userIdByEmail(d.db, email);
		const active =
			userId !== null && getUser(d.db, userId)?.disabled_at === null;
		let outcome: string;
		if (active || (userId === null && isInvited(d.db, email))) {
			const code = createEmailCode(d.db, email, "signin", null, now());
			sendInBackground(
				mailer,
				codeMail(email, code, lang, "signin", d.env.PUBLIC_URL),
			);
			outcome = "code";
		} else if (userId === null) {
			const r = recordAccessRequest(d.db, email, now());
			if (r === "new") alertAdmins();
			outcome = `request-${r}`;
		} else outcome = "disabled";
		log.info("email sign-in requested", { ip: ctx.ip, outcome });
		return json({ status: "sent" }, 202);
	}

	/**
	 * POST /v1/signin/verify: the emailed code for a device token, like POST /v1/pair. The first
	 * sign-in of an invited address creates its user (and agent account) the same way "Add person"
	 * does. Every failure has the same answer.
	 */
	async function signInVerify(ctx: Ctx): Promise<Response> {
		if (!d.mailer)
			return problem(503, "unavailable", "Email sign-in is not set up.");
		const ipKey = `code:${ctx.ip}`;
		if (!codeFailures.allowed(ipKey, now()))
			return rateLimited(
				"Too many wrong codes. Try again later.",
				codeFailures.retryAfterSeconds(ipKey, now()),
			);
		const body = await readJson(ctx.req);
		const email = normalizeEmail(body.email);
		const fail = () => {
			codeFailures.hit(ipKey, now());
			log.warn("email sign-in failed", { ip: ctx.ip });
			return problem(
				400,
				"invalid_code",
				"The code is wrong or expired. Ask for a new one.",
			);
		};
		if (
			!validEmail(email) ||
			!consumeEmailCode(d.db, email, "signin", body.code, null, now())
		)
			return fail();
		const existing = userIdByEmail(d.db, email);
		let user = existing === null ? null : getUser(d.db, existing);
		let created = false;
		if (user) {
			if (user.disabled_at !== null) return fail();
		} else {
			// Still invited? An admin may have removed the address since the code was sent.
			if (!isInvited(d.db, email)) return fail();
			user = await addUser(d.db, d.accounts, nameFromEmail(d.db, email), {
				email,
				now: now(),
			});
			// The language they signed in with, until they choose in the setup guide.
			if (body.lang === "sv" || body.lang === "en")
				user = setUserProfile(d.db, user.id, { language: body.lang }, now());
			created = true;
		}
		const name =
			typeof body.name === "string" && body.name.trim() ? body.name : "Browser";
		const { token, device } = createDevice(d.db, user.id, name, now());
		log.info("signed in by email", {
			device: device.id,
			user: user.id,
			created,
		});
		return json(
			{
				token,
				device: { id: device.id, name: device.name },
				user: { id: user.id, name: user.name },
				isAdmin: user.is_admin === 1,
				created,
			},
			201,
		);
	}

	/** /v1/me/email: the user's own sign-in address, confirmed with a code sent to it. */
	async function meEmail(ctx: Ctx, session: Session): Promise<Response> {
		const { req, url } = ctx;
		const { user } = session;
		if (req.method === "DELETE" && url.pathname === "/v1/me/email") {
			setUserEmail(d.db, user.id, null);
			log.info("sign-in email removed", { user: user.id });
			return json({ email: null });
		}
		if (req.method !== "POST")
			return problem(405, "method_not_allowed", "Method not allowed.");
		const body = await readJson(req);
		const key = `verify:${user.id}`;
		try {
			const email = parseEmail(body.email);
			if (url.pathname === "/v1/me/email") {
				const mailer = d.mailer;
				if (!mailer) return problem(503, "unavailable", "Email is not set up.");
				if (!verifyLimiter.hit(key, now()))
					return rateLimited(
						"Too many codes. Try again later.",
						verifyLimiter.retryAfterSeconds(key, now()),
					);
				// An address another user signs in with gets no code (the answer is the same).
				const owner = userIdByEmail(d.db, email);
				if (owner === null || owner === user.id) {
					const code = createEmailCode(d.db, email, "verify", user.id, now());
					sendInBackground(
						mailer,
						codeMail(
							email,
							code,
							signInLang(body.lang),
							"verify",
							d.env.PUBLIC_URL,
						),
					);
				}
				return json({ status: "sent" }, 202);
			}
			// /v1/me/email/verify
			if (
				!codeFailures.allowed(`code:${ctx.ip}`, now()) ||
				!consumeEmailCode(d.db, email, "verify", body.code, user.id, now())
			) {
				codeFailures.hit(`code:${ctx.ip}`, now());
				return problem(
					400,
					"invalid_code",
					"The code is wrong or expired. Ask for a new one.",
				);
			}
			setUserEmail(d.db, user.id, email);
			log.info("sign-in email set", { user: user.id });
			return json({ email });
		} catch (err) {
			if (err instanceof EmailError)
				return problem(err.status, "bad_email", err.message);
			throw err;
		}
	}

	/** /v1/invites…: the invite list and access requests. Admin only. */
	async function inviteRoutes(
		ctx: Ctx,
		session: Session,
	): Promise<Response | null> {
		const { req, url } = ctx;
		const path = url.pathname;
		if (path !== "/v1/invites" && !path.startsWith("/v1/invites/")) return null;
		if (!isAdmin(session)) return forbidden();
		const by = session.user.id;
		const list = () =>
			json({
				invites: listInvites(d.db),
				requests: listAccessRequests(d.db),
				email: Boolean(d.mailer),
			});
		if (path === "/v1/invites" && req.method === "GET") return list();
		if (req.method !== "POST")
			return problem(405, "method_not_allowed", "Method not allowed.");
		const body = await readJson(req);
		try {
			switch (path) {
				case "/v1/invites": {
					const { added } = addInvite(d.db, body.email, by, now());
					log.info("invite added", { by, added });
					return list();
				}
				case "/v1/invites/remove":
					if (!removeInvite(d.db, body.email))
						return problem(404, "not_found", "Not on the invite list.");
					log.info("invite removed", { by });
					return list();
				case "/v1/invites/approve":
					if (!approveAccessRequest(d.db, body.email, by, now()))
						return problem(404, "not_found", "No such request.");
					log.info("access request approved", { by });
					return list();
				case "/v1/invites/deny":
					if (!denyAccessRequest(d.db, body.email, now()))
						return problem(404, "not_found", "No such request.");
					log.info("access request denied", { by });
					return list();
				default:
					return problem(404, "not_found", "No such endpoint.");
			}
		} catch (err) {
			if (err instanceof EmailError)
				return problem(err.status, "bad_email", err.message);
			throw err;
		}
	}

	/**
	 * A new device for the caller's own user: an Apple Watch gets its token through its paired
	 * iPhone instead of a pairing code. Answers like POST /v1/pair.
	 */
	async function addCompanion(ctx: Ctx, session: Session): Promise<Response> {
		const key = `companion:${session.user.id}`;
		if (!companionLimiter.allowed(key, now())) {
			return problem(
				429,
				"rate_limited",
				"Too many new devices. Try again later.",
				{
					"Retry-After": String(companionLimiter.retryAfterSeconds(key, now())),
				},
			);
		}
		const body = await readJson(ctx.req);
		const name = typeof body.name === "string" ? body.name.trim() : "";
		if (!name) return problem(400, "bad_request", "Expected JSON with a name.");
		companionLimiter.hit(key, now());
		const { token, device } = new UserData(d.db, session.user).addDevice(
			name,
			now(),
		);
		log.info("companion device paired", {
			device: device.id,
			name: device.name,
			user: session.user.id,
			by: session.device.id,
		});
		return json(
			{
				token,
				device: { id: device.id, name: device.name },
				user: { id: session.user.id, name: session.user.name },
				isAdmin: isAdmin(session),
			},
			201,
		);
	}

	async function setPushToken(ctx: Ctx, session: Session): Promise<Response> {
		const data = new UserData(d.db, session.user);
		if (ctx.req.method === "DELETE") {
			data.setPushToken(session.device.id, null, now());
			return new Response(null, { status: 204 });
		}
		const body = await readJson(ctx.req);
		const { token, environment, topic } = body;
		if (typeof token !== "string" || !APNS_TOKEN_RE.test(token))
			return problem(400, "bad_request", "token: the APNs device token (hex).");
		if (environment !== "development" && environment !== "production")
			return problem(
				400,
				"bad_request",
				"environment: development or production",
			);
		if (typeof topic !== "string" || !BUNDLE_ID_RE.test(topic))
			return problem(400, "bad_request", "topic: the app's bundle id.");
		data.setPushToken(
			session.device.id,
			{ token: token.toLowerCase(), environment, topic },
			now(),
		);
		log.info("push token stored", {
			device: session.device.id,
			environment,
			topic,
		});
		return new Response(null, { status: 204 });
	}

	function quotaProblem(session: Session): Response | null {
		const over = overQuota(d.db, session.user, d.env, now());
		if (!over) return null;
		return problem(
			429,
			"quota_exceeded",
			over === "notes"
				? "You have reached today's note limit. Ask an admin to raise it."
				: "You have reached today's spending limit. Ask an admin to raise it.",
		);
	}

	async function createNote(ctx: Ctx, session: Session): Promise<Response> {
		const { device } = session;
		const data = new UserData(d.db, session.user);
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
		const existing = data.noteByIdempotencyKey(idem);
		if (existing) return json({ ...toView(existing), duplicate: true }, 200);
		const quota = quotaProblem(session);
		if (quota) return quota;

		const transcript = (fields.transcript ?? "").trim();
		if (transcript.length > 10_000)
			return problem(400, "bad_request", "The transcript is too long.");
		const language =
			fields.language && LANGUAGES.has(fields.language)
				? fields.language
				: null;
		const target = fields.target?.trim() || null;
		if (
			target &&
			!data.enabledTargets(d.targets).some((t) => t.id === target)
		) {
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
		const { note, created } = data.insertNote(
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
		countNote(d.db, data.id, today(d.env, now()));
		log.info("note received", {
			note: note.id,
			device: device.id,
			user: data.id,
			audioBytes,
			clientTranscript: Boolean(transcript),
		});
		d.events.publish(data.id, toView(note));
		d.pipeline.enqueue(note.id);
		return json({ ...toView(note), duplicate: false }, 202, {
			Location: `/v1/notes/${note.id}`,
		});
	}

	/** The user's own note updates, until the device is revoked or the user disabled. */
	function events(ctx: Ctx, session: Session): Response {
		const userId = session.user.id;
		const deviceId = session.device.id;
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
				const valid = () => {
					const s = authenticate(d.db, token, now());
					return s?.device.id === deviceId && s.user.id === userId;
				};
				send("retry: 3000\n: connected\n\n");
				const unsubscribe = d.events.subscribe(userId, (note) => {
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
		if (path === "/v1/signin" && method === "GET")
			return json({ email: Boolean(d.mailer) });
		if (path === "/v1/signin/email" && method === "POST")
			return signInStart(ctx);
		if (path === "/v1/signin/verify" && method === "POST")
			return signInVerify(ctx);
		if (path === "/oauth/callback" && method === "GET")
			return oauthCallback(ctx);
		if (path === "/oauth/confirm" && method === "POST")
			return oauthConfirm(ctx);
		if (path === "/oauth/page.css" && method === "GET")
			return new Response(PAGE_CSS, {
				headers: {
					"Content-Type": "text/css; charset=utf-8",
					"Cache-Control": "public, max-age=3600",
				},
			});

		if (path.startsWith("/v1/")) {
			const session = requireSession(ctx);
			if (session instanceof Response) return session;
			const { device, user } = session;
			const data = new UserData(d.db, user);

			if (path === "/v1/me" && method === "GET")
				return json({
					device: {
						id: device.id,
						name: device.name,
						created_at: device.created_at,
						last_seen_at: device.last_seen_at,
					},
					user: {
						id: user.id,
						name: user.name,
						isAdmin: isAdmin(session),
						account: d.accounts.account(user.id).name,
					},
					isAdmin: isAdmin(session),
					usage: {
						...data.usage(today(d.env, now())),
						limits: limitsFor(user, d.env),
					},
					// The user's own push topic (theirs to see and change).
					ntfyUrl: user.ntfy_url,
					// The address they sign in with, and whether this server sends codes.
					email: user.email,
					emailSignIn: Boolean(d.mailer),
					language: user.language,
					onboarding: {
						step: user.onboarding_step,
						steps: ONBOARDING_STEPS,
						done: user.onboarded_at !== null,
					},
				});
			if (path === "/v1/me/email" || path === "/v1/me/email/verify")
				return meEmail(ctx, session);
			if (path === "/v1/me" && method === "PATCH") {
				const body = await readJson(ctx.req);
				if (
					body.ntfyUrl !== undefined &&
					body.ntfyUrl !== null &&
					typeof body.ntfyUrl !== "string"
				)
					return problem(
						400,
						"bad_request",
						"ntfyUrl must be a string or null.",
					);
				let updated: User = user;
				try {
					d.db.transaction(() => {
						if (body.name !== undefined)
							updated = renameUser(d.db, user.id, String(body.name).trim());
						if (body.ntfyUrl !== undefined)
							updated = setUserLimits(
								d.db,
								user.id,
								{ ntfyUrl: (body.ntfyUrl as string | null) ?? null },
								d.env.NTFY_URL,
							);
						if (
							body.language !== undefined ||
							body.onboardingStep !== undefined ||
							body.onboardingDone !== undefined
						)
							updated = setUserProfile(
								d.db,
								user.id,
								{
									language: body.language,
									step: body.onboardingStep,
									done: body.onboardingDone,
								},
								now(),
							);
					})();
				} catch (err) {
					if (err instanceof UserError)
						return problem(err.status, "user_error", err.message);
					throw err;
				}
				if (body.ntfyUrl !== undefined)
					log.info("notifications changed", {
						user: user.id,
						ntfy: updated.ntfy_url !== null,
					});
				return json(profile(updated));
			}
			if (path === "/v1/me/notify-test" && method === "POST") {
				const lang = user.language === "sv" ? "sv" : "en";
				if (!user.ntfy_url)
					return problem(409, "conflict", "Set a notification topic first.");
				if (!d.notifier || !testPushLimiter.hit(`push:${user.id}`, now()))
					return problem(429, "rate_limited", "Try again later.");
				const ok = await d.notifier.alert(
					{
						title: "Springbud",
						message:
							lang === "sv" ? "Notiserna fungerar." : "Notifications work.",
						path: "/",
					},
					[user],
				);
				return ok
					? json({ sent: true })
					: problem(502, "push_failed", "The notification could not be sent.");
			}
			const userRes = await userRoutes(ctx, session);
			if (userRes) return userRes;
			const inviteRes = await inviteRoutes(ctx, session);
			if (inviteRes) return inviteRes;
			const agentRes = await agentRoutes(ctx, session);
			if (agentRes) return agentRes;
			const appRes = await appRoutes(ctx, session);
			if (appRes) return appRes;
			if (path === "/v1/events" && method === "GET")
				return events(ctx, session);
			const fm = path.match(/^\/v1\/oauth\/flows\/([A-Za-z0-9_-]{1,64})$/);
			if (fm && method === "GET") {
				// Only the device that started the sign-in sees it; anyone else gets a 404.
				const flow = d.apps?.enabled
					? d.apps.flowStatus(fm[1] as string, {
							userId: user.id,
							deviceId: device.id,
						})
					: null;
				return flow
					? json({ flow })
					: problem(404, "not_found", "No such sign-in.");
			}

			if (path === "/v1/notes" && method === "POST")
				return createNote(ctx, session);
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
					notes: data.notes(since, limit).map(toView),
					now: new Date(now()).toISOString(),
				});
			}
			const m = path.match(
				/^\/v1\/notes\/([0-9a-f-]{36})(?:\/(approve|reject|retry))?$/,
			);
			if (m) {
				const id = m[1] as string;
				const action = m[2];
				const own = data.note(id);
				// Approving or rejecting: the note's owner, or an admin (who sees only that the
				// decision went through, not the note). Everything else: the owner only.
				const decide = action === "approve" || action === "reject";
				const found =
					own ?? (decide && isAdmin(session) ? getNote(d.db, id) : null);
				if (!found) return problem(404, "not_found", "No such note.");
				if (!action && method === "GET") return json(toView(found));
				if (action && method === "POST") {
					if (action === "retry") {
						const quota = quotaProblem(session);
						if (quota) return quota;
					}
					try {
						const note =
							action === "approve"
								? d.pipeline.approve(id)
								: action === "reject"
									? d.pipeline.reject(id)
									: d.pipeline.retry(id);
						log.info(`note ${action}`, {
							note: id,
							device: device.id,
							user: user.id,
							owner: note.user_id,
						});
						return own
							? json(toView(note), 202)
							: json({ id: note.id, status: note.status }, 202);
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
					targets: d.targets.map((t) => ({
						...targetView(t, data.mode(t)),
						enabled: data.targetEnabled(t.id),
					})),
					modes: CONVERSATION_MODES,
				});
			}
			const mm = path.match(/^\/v1\/targets\/([a-z][a-z0-9_]{0,31})\/mcp$/);
			if (mm) return mcpRoute(ctx, data, mm[1] as string);
			const tm = path.match(
				/^\/v1\/targets\/([a-z][a-z0-9_]{0,31})\/(mode|reset|enabled)$/,
			);
			if (tm && method === "POST") {
				const target = d.targets.find((t) => t.id === tm[1]);
				if (!target) return problem(404, "not_found", "No such target.");
				if (tm[2] === "reset") {
					data.resetConversations(target.id);
					return json({ ok: true });
				}
				const body = await readJson(req);
				if (tm[2] === "enabled") {
					if (typeof body.enabled !== "boolean")
						return problem(400, "bad_request", "enabled: true or false");
					data.setTargetEnabled(target.id, body.enabled);
					return json({
						...targetView(target, data.mode(target)),
						enabled: body.enabled,
					});
				}
				if (!(CONVERSATION_MODES as readonly unknown[]).includes(body.mode)) {
					return problem(
						400,
						"bad_request",
						`mode: one of ${CONVERSATION_MODES.join(", ")}`,
					);
				}
				data.setMode(target.id, body.mode as ConversationMode);
				return json({
					...targetView(target, body.mode as string),
					enabled: data.targetEnabled(target.id),
				});
			}

			if (path === "/v1/devices" && method === "GET") {
				return json({ devices: data.devices(), current: device.id });
			}
			if (path === "/v1/devices/companion" && method === "POST")
				return addCompanion(ctx, session);
			if (
				path === "/v1/devices/push-token" &&
				(method === "POST" || method === "DELETE")
			)
				return setPushToken(ctx, session);
			const dm = path.match(/^\/v1\/devices\/([0-9a-f-]{36})$/);
			if (dm && method === "DELETE") {
				// Only the user's own devices; an admin removes another user's devices by
				// disabling or deleting that user.
				const revoked = data.revokeDevice(dm[1] as string, now());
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
			for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
				// The sign-in pages bring their own (stricter: no script) CSP.
				if (k === "Content-Security-Policy" && res.headers.has(k)) continue;
				res.headers.set(k, v);
			}
			if (d.env.PUBLIC_URL.startsWith("https://")) {
				res.headers.set("Strict-Transport-Security", "max-age=31536000");
			}
			return res;
		},
	};
}
