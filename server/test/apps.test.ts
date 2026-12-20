import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SecretBox, SecretBoxError } from "../src/apps/crypto.ts";
import {
	AppGateway,
	exposedName,
	flowCookieName,
	toolGate,
	type UserApps,
} from "../src/apps/gateway.ts";
import { parseRpcBody } from "../src/apps/mcp-client.ts";
import {
	authServerMetadataUrls,
	discover,
	pkce,
	refreshTokens,
	registerClient,
	resourceMetadataUrls,
} from "../src/apps/oauth.ts";
import { createProxy } from "../src/apps/proxy.ts";
import type { TargetConfig } from "../src/config.ts";
import { setLogLevel } from "../src/log.ts";
import { getNote, insertNote } from "../src/notes/store.ts";
import { route } from "../src/router/router.ts";
import { buildClaudeArgs } from "../src/targets/claude.ts";
import {
	APPS_TOKEN_ENV,
	buildCodexArgs,
	CodexRunner,
} from "../src/targets/codex.ts";
import { agentAccount, type Launch } from "../src/targets/runner.ts";
import { getUser, setUserDisabled, type User } from "../src/users/store.ts";
import {
	type Harness,
	harness,
	pairDevice,
	req,
	target,
	testEnv,
	toolCall,
	user,
} from "./helpers.ts";
import { MOCK_TOOLS, type Mock, startMock } from "./mock-mcp.ts";

const KEY = "11".repeat(32);
const CLAUDE = target({
	id: "claude",
	kind: "claude_code",
	description: "General agent: research, planning, multi-step work",
	workdir: "/workspace/claude",
});
const CODEX = target({
	id: "codex",
	kind: "codex",
	description: "Coding agent",
	workdir: "/workspace/codex",
});

// Every log line, at the most verbose level: no token, code or secret may appear in it.
const logged: string[] = [];
const original = { log: console.log, error: console.error };
beforeAll(() => {
	setLogLevel("debug", false);
	console.log = (...a: unknown[]) => logged.push(a.join(" "));
	console.error = (...a: unknown[]) => logged.push(a.join(" "));
});
afterAll(() => {
	console.log = original.log;
	console.error = original.error;
	setLogLevel("error", true);
});

let mocks: Mock[] = [];
afterEach(() => {
	for (const m of mocks) m.stop();
	mocks = [];
});

function mock(o: Parameters<typeof startMock>[0] = {}): Mock {
	const m = startMock(o);
	mocks.push(m);
	return m;
}

/** A user's apps, with add and connect bound to one of the user's devices. */
type TestApps = Omit<UserApps, "add" | "connect"> & {
	add: (input: Parameters<UserApps["add"]>[0]) => ReturnType<UserApps["add"]>;
	connect: (id: string, token?: string) => ReturnType<UserApps["connect"]>;
};

type AppHarness = Harness & {
	apps: AppGateway;
	/** User 1's apps (direct calls bind sign-ins to user 1's device). */
	u1: TestApps;
	/** User 1's device token. */
	token: string;
};

/** A user's apps, with sign-ins bound to one of their devices. */
function appsOf(
	gateway: AppGateway,
	userId: number,
	deviceId: string,
): TestApps {
	const apps = gateway.forUser(userId);
	const binding = { deviceId };
	return Object.assign(Object.create(apps) as UserApps, {
		add: (input: Parameters<UserApps["add"]>[0]) => apps.add(input, binding),
		connect: (id: string, token?: string) => apps.connect(id, token, binding),
	});
}

/** A harness with connected apps, whose clock the mock server shares. */
function appHarness(
	opts: {
		targets?: TargetConfig[];
		source?: Record<string, string>;
		appReturnUrl?: string;
	} = {},
): AppHarness {
	const h = harness({
		targets: opts.targets ?? [CLAUDE],
		apps: ({ db, clock }) =>
			new AppGateway({
				db,
				box: SecretBox.fromEnv(KEY),
				publicUrl: "https://springbud.example",
				targets: (opts.targets ?? [CLAUDE])
					.filter((t) => t.kind !== "webhook")
					.map((t) => t.id),
				proxyUrl: "http://127.0.0.1:3311/mcp",
				source: opts.source ?? {},
				allowHttp: true,
				...(opts.appReturnUrl ? { appReturnUrl: opts.appReturnUrl } : {}),
				now: () => clock.now,
			}),
	});
	const owner = pairDevice(h);
	const apps = h.apps as AppGateway;
	return Object.assign(h, {
		apps,
		u1: appsOf(apps, 1, owner.device.id),
		token: owner.token,
	});
}

/** The flow cookie an add or connect response set, as a Cookie header value. */
function flowCookie(res: Response): string {
	const set = res.headers.get("set-cookie") ?? "";
	expect(set).toMatch(/^sb_oauth_[0-9a-f]{16}=[A-Za-z0-9_-]+; /);
	expect(set).toContain("Path=/oauth/callback");
	expect(set).toContain("HttpOnly");
	expect(set).toContain("SameSite=Lax");
	expect(set).toContain("Secure");
	return set.split(";")[0] as string;
}

type FlowStart = { id: string; returnMode: string; expiresAt: string };

/** Starts an OAuth add over the API and consents at the mock provider. */
async function startOAuth(
	h: Harness,
	m: Mock,
	token: string,
	extra: Record<string, unknown> = {},
) {
	const add = await h.app.fetch(
		req("/v1/apps", {
			token,
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ url: m.mcpUrl, name: "Familjen", ...extra }),
		}),
	);
	expect(add.status).toBe(201);
	const { app, authorizeUrl, flow } = (await add.json()) as {
		app: { id: string; status: string };
		authorizeUrl: string;
		flow: FlowStart;
	};
	expect(flow.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
	const cookie = extra.returnMode === "native" ? "" : flowCookie(add);
	if (extra.returnMode === "native")
		expect(add.headers.get("set-cookie")).toBeNull();
	const consent = await fetch(authorizeUrl, { redirect: "manual" });
	const back = new URL(consent.headers.get("location") as string);
	return { app, authorizeUrl, back, cookie, flow };
}

/** The callback, as a browser without the starting browser's cookie (or with the given one). */
function callback(h: Harness, back: URL, headers: Record<string, string> = {}) {
	return h.app.fetch(
		req(`/oauth/callback${back.search}`, {
			headers: { "Accept-Language": "en", ...headers },
		}),
	);
}

/** The hidden fields of a confirmation page. */
async function confirmForm(res: Response) {
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toContain("text/html");
	const html = await res.text();
	const field = (name: string) =>
		html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? "";
	return { html, flow: field("flow"), token: field("token") };
}

/** The confirmation page's POST. */
function confirmPost(
	h: Harness,
	fields: Record<string, string>,
	headers: Record<string, string> = {},
) {
	return h.app.fetch(
		req("/oauth/confirm", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				"Accept-Language": "en",
				Origin: "null",
				...headers,
			},
			body: new URLSearchParams(fields).toString(),
		}),
	);
}

/** A sign-in's status, as a device sees it. */
async function flowStatus(h: Harness, token: string, id: string) {
	const res = await h.app.fetch(req(`/v1/oauth/flows/${id}`, { token }));
	return {
		status: res.status,
		body: (res.status === 200 ? await res.json() : null) as {
			flow: {
				id: string;
				app: string;
				status: string;
				matchCode?: string;
				error?: string;
				expiresAt: string;
			};
		} | null,
	};
}

/** Connects the mock app through the real flow: discovery, DCR, consent (PKCE), callback. */
async function connectOAuth(h: AppHarness, m: Mock, token: string) {
	const add = await h.app.fetch(
		req("/v1/apps", {
			token,
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ url: m.mcpUrl, name: "Familjen" }),
		}),
	);
	expect(add.status).toBe(201);
	const { app, authorizeUrl } = (await add.json()) as {
		app: { id: string; status: string };
		authorizeUrl: string;
	};
	expect(app.status).toBe("pending");
	const cookie = flowCookie(add);
	// The user consents at the provider, which redirects back to the callback.
	const consent = await fetch(authorizeUrl, { redirect: "manual" });
	expect(consent.status).toBe(302);
	const back = new URL(consent.headers.get("location") as string);
	expect(back.origin + back.pathname).toBe(
		"https://springbud.example/oauth/callback",
	);
	// In the same browser: it sends back the cookie set when the sign-in started.
	const cb = await h.app.fetch(
		req(`/oauth/callback${back.search}`, { headers: { Cookie: cookie } }),
	);
	return { app, authorizeUrl, back, cb, cookie };
}

async function addNote(h: Harness, transcript: string): Promise<string> {
	const { note } = insertNote(
		h.db,
		{
			userId: 1,
			deviceId: "device-1",
			idempotencyKey: crypto.randomUUID(),
			audioPath: null,
			audioMime: null,
			audioBytes: null,
			clientTranscript: transcript,
			language: null,
			requestedTarget: null,
		},
		h.clock.now,
	);
	h.pipeline.enqueue(note.id);
	await h.pipeline.idle();
	return note.id;
}

describe("token encryption", () => {
	test("round-trips, binds the context and detects tampering", () => {
		const box = SecretBox.fromEnv(KEY) as SecretBox;
		const sealed = box.sealJson(
			{ access_token: "secret-value" },
			"app:a:tokens",
		);
		expect(sealed.startsWith("v1:")).toBe(true);
		expect(sealed).not.toContain("secret-value");
		expect(box.openJson(sealed, "app:a:tokens")).toEqual({
			access_token: "secret-value",
		});
		// Same plaintext, fresh IV.
		expect(box.seal("x", "c")).not.toBe(box.seal("x", "c"));
		// Another app's row cannot be swapped in.
		expect(() => box.openJson(sealed, "app:b:tokens")).toThrow(SecretBoxError);
		const raw = Buffer.from(sealed.slice(3), "base64");
		raw[20] = (raw[20] as number) ^ 1;
		expect(() =>
			box.open(`v1:${raw.toString("base64")}`, "app:a:tokens"),
		).toThrow(SecretBoxError);
		// Another key cannot open it.
		expect(() =>
			(SecretBox.fromEnv("22".repeat(32)) as SecretBox).open(
				sealed,
				"app:a:tokens",
			),
		).toThrow(SecretBoxError);
	});

	test("key formats", () => {
		expect(SecretBox.fromEnv("")).toBeNull();
		expect(
			SecretBox.fromEnv(Buffer.alloc(32, 7).toString("base64")),
		).not.toBeNull();
		expect(() => SecretBox.fromEnv("too-short")).toThrow();
	});
});

describe("OAuth client", () => {
	test("discovers metadata, registers, and builds PKCE (S256)", async () => {
		const m = mock();
		const found = await discover(m.mcpUrl, { allowHttp: true });
		expect(found.requiresAuth).toBe(true);
		expect(found.resource).toBe(m.mcpUrl);
		expect(found.authServer?.token_endpoint).toBe(`${m.url}/token`);
		expect(found.scope).toBe("shopping:read shopping:write");
		const client = await registerClient(
			found.authServer as NonNullable<typeof found.authServer>,
			"https://springbud.example/oauth/callback",
			{ allowHttp: true },
		);
		expect(client).toEqual({ client_id: "client_1", source: "dcr" });
		const { verifier, challenge } = pkce();
		expect(verifier.length).toBeGreaterThanOrEqual(43);
		expect(challenge).toBe(
			new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
		);
	});

	test("refuses http without opt-in, and lists well-known URLs per the specs", async () => {
		await expect(discover("http://127.0.0.1:1/mcp")).rejects.toThrow(/https/);
		expect(resourceMetadataUrls("https://a.example/mcp/v1")).toEqual([
			"https://a.example/.well-known/oauth-protected-resource/mcp/v1",
			"https://a.example/.well-known/oauth-protected-resource",
		]);
		expect(authServerMetadataUrls("https://github.com/login/oauth")).toEqual([
			"https://github.com/.well-known/oauth-authorization-server/login/oauth",
			"https://github.com/.well-known/openid-configuration/login/oauth",
			"https://github.com/login/oauth/.well-known/openid-configuration",
		]);
	});

	test("refresh keeps the old refresh token when the server does not rotate it", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({
					access_token: "new-at",
					token_type: "bearer",
					expires_in: 60,
				}),
		});
		try {
			const t = await refreshTokens({
				meta: {
					authorization_endpoint: "x",
					token_endpoint: `http://127.0.0.1:${server.port}/token`,
				},
				client: { client_id: "c", source: "dcr" },
				refreshToken: "old-rt",
				resource: "https://r.example/mcp",
				http: { allowHttp: true },
				now: 1000,
			});
			expect(t).toEqual({
				access_token: "new-at",
				token_type: "bearer",
				refresh_token: "old-rt",
				expires_at: 61_000,
			});
		} finally {
			server.stop(true);
		}
	});

	test("parses JSON-RPC answers from JSON and from event streams", () => {
		expect(
			parseRpcBody(
				'{"jsonrpc":"2.0","id":3,"result":{"a":1}}',
				"application/json",
				3,
			),
		).toEqual({
			jsonrpc: "2.0",
			id: 3,
			result: { a: 1 },
		} as never);
		const sse =
			'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":4,"result":{"ok":true}}\n\n';
		expect(parseRpcBody(sse, "text/event-stream", 4)?.result).toEqual({
			ok: true,
		});
	});
});

describe("connected apps: OAuth round trip", () => {
	test("connect, list tools, call, refresh on expiry and on 401; tokens encrypted, never logged", async () => {
		let nowFn = () => Date.now();
		const m = mock({ now: () => nowFn(), expiresIn: 600 });
		const h = appHarness();
		nowFn = () => h.clock.now;
		const token = h.token;
		logged.length = 0;

		const { app, back, cb, cookie } = await connectOAuth(h, m, token);
		expect(cb.status).toBe(302);
		expect(cb.headers.get("location")).toBe(
			`/?app=${app.id}&result=connected#connections`,
		);
		expect(m.registered[0]?.redirect_uris).toEqual([
			"https://springbud.example/oauth/callback",
		]);

		const view = h.u1.get(app.id);
		expect(view?.status).toBe("connected");
		expect(view?.tools.map((t) => t.name)).toEqual(
			MOCK_TOOLS.map((t) => t.name),
		);
		expect(view?.scopes).toEqual(["shopping:read", "shopping:write"]);
		expect(view?.permissions).toEqual({ router: "*", claude: "*" });

		// The state is single use.
		const again = await callback(h, back);
		expect(again.status).toBe(410);
		expect(await again.text()).toContain("already been used");
		const replay = await h.app.fetch(
			req(`/oauth/callback${back.search}`, { headers: { Cookie: cookie } }),
		);
		expect(replay.headers.get("location")).toBe("/?result=error#connections");
		expect(m.accessTokens.size).toBe(1);

		// Stored encrypted only.
		const row = h.db
			.query("SELECT tokens_enc, client_enc FROM apps WHERE id = ?")
			.get(app.id) as {
			tokens_enc: string;
			client_enc: string;
		};
		const [access] = [...m.accessTokens];
		expect(row.tokens_enc.startsWith("v1:")).toBe(true);
		expect(row.tokens_enc).not.toContain(access as string);
		expect(row.client_enc).not.toContain("client_1");
		// The finished flow stays (for the device's status) without anything secret in it.
		expect(
			h.db
				.query("SELECT status, code_enc, confirm_hash FROM oauth_flows")
				.all(),
		).toEqual([{ status: "connected", code_enc: null, confirm_hash: null }]);

		// A call goes through with the access token.
		const res = await h.u1.call(app.id, "list_shopping", {});
		expect(res.content[0]?.text).toBe("ran list_shopping {}");
		expect(m.calls.at(-1)?.token).toBe(access as string);
		expect(h.u1.get(app.id)?.lastUsedAt).not.toBeNull();

		// Near expiry: refreshed before the call (and the refresh token rotates).
		h.clock.now += 590_000;
		await h.u1.call(app.id, "list_shopping", {});
		expect(m.refreshes).toBe(1);
		expect(m.calls.at(-1)?.token).not.toBe(access as string);

		// Revoked server-side: a 401 triggers one refresh and a retry.
		m.revokeAccess();
		await h.u1.call(app.id, "list_shopping", {});
		expect(m.refreshes).toBe(2);

		// A refresh token that stops working: the app asks to be connected again.
		m.revokeAccess();
		m.refreshTokens.clear();
		await expect(h.u1.call(app.id, "list_shopping", {})).rejects.toThrow(
			/connected again|not connected/,
		);
		expect(h.u1.get(app.id)?.status).toBe("needs_auth");

		// Nothing secret in any log line.
		const all = logged.join("\n");
		for (const secret of [
			...m.accessTokens,
			back.searchParams.get("code"),
			back.searchParams.get("state"),
		])
			expect(all).not.toContain(secret as string);
		expect(all).not.toMatch(/at_|rt_|code_/);
	});

	test("a pasted token (bearer) is encrypted and used; a wrong one is not", async () => {
		const m = mock({ staticToken: "pat-secret-123" });
		const h = appHarness();
		const res = await h.u1.add({
			url: m.mcpUrl,
			name: "Familjen",
			token: "pat-secret-123",
		});
		expect(res.authorizeUrl).toBeNull();
		expect(res.app.auth).toBe("bearer");
		expect(res.app.status).toBe("connected");
		const row = h.db.query("SELECT tokens_enc FROM apps").get() as {
			tokens_enc: string;
		};
		expect(row.tokens_enc).not.toContain("pat-secret-123");
		await h.u1.call(res.app.id, "list_shopping", {});
		expect(m.calls[0]?.token).toBe("pat-secret-123");

		await expect(h.u1.connect(res.app.id, "wrong-token")).rejects.toThrow();
		expect(h.u1.get(res.app.id)?.status).toBe("needs_auth");
	});

	test("a server without registration needs a configured client", async () => {
		const m = mock({ dcr: false });
		const h = appHarness();
		await expect(h.u1.add({ url: m.mcpUrl, name: "Slackish" })).rejects.toThrow(
			/OAUTH_CLIENT_ID_SLACKISH/,
		);
		const withClient = appHarness({
			source: { OAUTH_CLIENT_ID_SLACKISH: "env-client" },
		});
		const res = await withClient.u1.add({ url: m.mcpUrl, name: "Slackish" });
		expect(
			new URL(res.authorizeUrl as string).searchParams.get("client_id"),
		).toBe("env-client");
	});

	test("every user manages their own apps (not admin only), and presets are listed", async () => {
		const h = appHarness();
		const member = pairDevice(h, { user: user(h, "Member") });
		expect(member.user.is_admin).toBe(0);
		expect(
			(await h.app.fetch(req("/v1/apps", { token: member.token }))).status,
		).toBe(200);
		const res = await h.app.fetch(
			req("/v1/apps/presets", { token: member.token }),
		);
		const { presets } = (await res.json()) as {
			presets: { id: string; ready: boolean }[];
		};
		expect(presets.map((p) => p.id)).toEqual([
			"familjen",
			"slack",
			"github",
			"notion",
			"linear",
			"google_calendar",
		]);
		expect(presets.find((p) => p.id === "slack")?.ready).toBe(false);
		expect(presets.find((p) => p.id === "notion")?.ready).toBe(true);
	});
});

describe("connected apps are per user", () => {
	const json = { "Content-Type": "application/json" };

	test("nobody sees or changes another user's apps; the same app id exists per user", async () => {
		const mA = mock({ staticToken: "token-a" });
		const mB = mock({ staticToken: "token-b" });
		const h = appHarness();
		const b = pairDevice(h, { user: user(h, "Member") });
		const add = (token: string, m: Mock, appToken: string) =>
			h.app.fetch(
				req("/v1/apps", {
					token,
					method: "POST",
					headers: json,
					body: JSON.stringify({
						url: m.mcpUrl,
						name: "Familjen",
						token: appToken,
					}),
				}),
			);
		const a = await add(h.token, mA, "token-a");
		expect(a.status).toBe(201);
		const id = ((await a.json()) as { app: { id: string } }).app.id;
		expect(id).toBe("familjen");

		// B: an empty list, and A's app does not exist for any action.
		const list = (await (
			await h.app.fetch(req("/v1/apps", { token: b.token }))
		).json()) as { apps: unknown[] };
		expect(list.apps).toEqual([]);
		const as = (method: string, path: string, body?: unknown) =>
			h.app.fetch(
				req(path, {
					token: b.token,
					method,
					headers: json,
					...(body ? { body: JSON.stringify(body) } : {}),
				}),
			);
		expect((await as("GET", `/v1/apps/${id}`)).status).toBe(404);
		expect((await as("DELETE", `/v1/apps/${id}`)).status).toBe(404);
		expect(
			(await as("POST", `/v1/apps/${id}/connect`, { token: "x" })).status,
		).toBe(404);
		expect((await as("POST", `/v1/apps/${id}/refresh`)).status).toBe(404);
		expect(
			(
				await as("PUT", `/v1/apps/${id}/permissions`, {
					consumer: "claude",
					tools: "*",
				})
			).status,
		).toBe(404);
		expect(h.u1.get(id)?.status).toBe("connected");
		expect(mA.calls).toEqual([]);

		// B adds their own app with the same id.
		const bAdd = await add(b.token, mB, "token-b");
		expect(bAdd.status).toBe(201);
		expect(((await bAdd.json()) as { app: { id: string } }).app.id).toBe(id);
		const rows = h.db
			.query("SELECT user_id, id FROM apps ORDER BY user_id")
			.all();
		expect(rows).toEqual([
			{ user_id: 1, id },
			{ user_id: 2, id },
		]);

		// Calls use each user's own app and token.
		await h.apps.forUser(2).call(id, "list_shopping", {});
		expect(mB.calls.map((c) => c.token)).toEqual(["token-b"]);
		expect(mA.calls).toEqual([]);

		// B removing "their" app leaves A's.
		const del = await as("DELETE", `/v1/apps/${id}`);
		expect(del.status).toBe(200);
		expect(h.u1.get(id)?.status).toBe("connected");
		expect(h.apps.forUser(2).list()).toEqual([]);
	});

	test("an agent run's proxy token reaches only its own user's apps", async () => {
		const mA = mock({ staticToken: "token-a" });
		const mB = mock({ staticToken: "token-b" });
		const h = appHarness();
		const bUser = user(h, "Member");
		const b = pairDevice(h, { user: bUser });
		const { app } = await h.u1.add({
			url: mA.mcpUrl,
			name: "Familjen",
			token: "token-a",
		});
		await appsOf(h.apps, bUser.id, b.device.id).add({
			url: mB.mcpUrl,
			name: "Familjen",
			token: "token-b",
		});
		// Another of B's apps that A has no counterpart for.
		await appsOf(h.apps, bUser.id, b.device.id).add({
			url: mB.mcpUrl,
			name: "Privat",
			token: "token-b",
		});
		const proxy = createProxy(h.apps);
		const run = h.u1.openRun({
			noteId: "n1",
			targetId: "claude",
			transcript: "lista",
			timeoutMs: 60_000,
		});
		const token = run?.token as string;
		expect(h.apps.runFor(token)?.userId).toBe(1);
		const call = (body: unknown) =>
			proxy
				.fetch(
					new Request("http://127.0.0.1:3311/mcp", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${token}`,
						},
						body: JSON.stringify(body),
					}),
				)
				// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC test payloads
				.then((r) => r.json() as Promise<Record<string, any>>);
		const list = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		const names = list.result.tools.map((t: { name: string }) => t.name);
		expect(names.every((n: string) => n.startsWith(`${app.id}__`))).toBe(true);
		expect(names.some((n: string) => n.startsWith("privat__"))).toBe(false);
		await call({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: `${app.id}__list_shopping`, arguments: {} },
		});
		const other = await call({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "privat__list_shopping", arguments: {} },
		});
		expect(other.result.isError).toBe(true);
		expect(mA.calls.map((c) => c.token)).toEqual(["token-a"]);
		expect(mB.calls).toEqual([]);
		run?.close();
	});

	test("a note's hand-off opens a run for the note owner's apps", async () => {
		const mA = mock({ staticToken: "token-a" });
		const mB = mock({ staticToken: "token-b" });
		const h = appHarness();
		const bUser = user(h, "Member");
		const b = pairDevice(h, { user: bUser });
		await appsOf(h.apps, bUser.id, b.device.id).add({
			url: mB.mcpUrl,
			name: "Familjen",
			token: "token-b",
		});
		await h.u1.add({ url: mA.mcpUrl, name: "Familjen", token: "token-a" });
		const proxy = createProxy(h.apps);
		h.model.route = (u) => ({
			content: null,
			toolCalls: [toolCall("handoff_claude", { instruction: u, risk: "none" })],
		});
		h.runner.during = async (input) => {
			expect(input.user.id).toBe(2);
			expect(input.user.account.name).toBe("sb-u2");
			expect(h.apps.runFor(input.apps?.token as string)?.userId).toBe(2);
			await proxy.fetch(
				new Request("http://127.0.0.1:3311/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${input.apps?.token}`,
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "familjen__list_shopping", arguments: {} },
					}),
				}),
			);
		};
		const { note } = insertNote(
			h.db,
			{
				userId: 2,
				deviceId: b.device.id,
				idempotencyKey: crypto.randomUUID(),
				audioPath: null,
				audioMime: null,
				audioBytes: null,
				clientTranscript: "Planera middagar",
				language: null,
				requestedTarget: null,
			},
			h.clock.now,
		);
		h.pipeline.enqueue(note.id);
		await h.pipeline.idle();
		expect(getNote(h.db, note.id)?.status).toBe("done");
		expect(mB.calls.map((c) => c.token)).toEqual(["token-b"]);
		expect(mA.calls).toEqual([]);
	});

	test("the starting browser completes at once; a wrong cookie is refused", async () => {
		const m = mock();
		const h = appHarness();
		// A wrong value under the right name is refused, and the flow is over.
		const first = await startOAuth(h, m, h.token);
		const name = flowCookieName(first.back.searchParams.get("state") as string);
		expect(first.cookie.startsWith(`${name}=`)).toBe(true);
		const forged = await h.app.fetch(
			req(`/oauth/callback${first.back.search}`, {
				headers: { Cookie: `${name}=not-the-value` },
			}),
		);
		expect(forged.headers.get("location")).toBe("/?result=error#connections");
		expect(h.u1.get(first.app.id)?.status).not.toBe("connected");
		expect(
			(await flowStatus(h, h.token, first.flow.id)).body?.flow,
		).toMatchObject({ status: "failed", error: "browser" });
		// Nor can it be finished afterwards without the cookie.
		const later = await callback(h, first.back);
		expect(later.status).toBe(410);
		expect(m.accessTokens.size).toBe(0);

		// The real browser: connected, and the cookie is cleared.
		const second = await startOAuth(h, m, h.token);
		const ok = await h.app.fetch(
			req(`/oauth/callback${second.back.search}`, {
				headers: { Cookie: `other=1; ${second.cookie}` },
			}),
		);
		expect(ok.headers.get("location")).toBe(
			`/?app=${second.app.id}&result=connected#connections`,
		);
		expect(ok.headers.get("set-cookie")).toContain("Max-Age=0");
		expect(h.u1.get(second.app.id)?.status).toBe("connected");
		expect((await flowStatus(h, h.token, second.flow.id)).body?.flow).toEqual({
			id: second.flow.id,
			app: second.app.id,
			status: "connected",
			expiresAt: second.flow.expiresAt,
		});
	});

	test("cross-user: B's link opened in A's browser can only connect B's app, after B's name is shown", async () => {
		const m = mock();
		const h = appHarness();
		const b = pairDevice(h, { user: user(h, "Member"), name: "Member phone" });
		// B starts a sign-in and the link ends up in A's browser, which has a sign-in cookie of its
		// own but not B's; A consents with A's account.
		const bFlow = await startOAuth(h, m, b.token);
		const aFlow = await startOAuth(h, m, h.token);
		const page = await confirmForm(
			await callback(h, bFlow.back, { Cookie: aFlow.cookie }),
		);
		// Nothing is connected (or even exchanged) before the explicit confirmation, and the page
		// says whose Springbud this goes to.
		expect(m.accessTokens.size).toBe(0);
		expect(page.html).toContain("Springbud user Member");
		expect(page.html).toContain("Member phone");
		expect(h.apps.forUser(2).get(bFlow.app.id)?.status).not.toBe("connected");
		// Confirming connects B's app (the starter's), never A's.
		const done = await confirmPost(h, { flow: page.flow, token: page.token });
		expect(done.status).toBe(200);
		expect(h.apps.forUser(2).get(bFlow.app.id)?.status).toBe("connected");
		expect(h.u1.get(aFlow.app.id)?.status).not.toBe("connected");
		expect(
			h.db
				.query(
					"SELECT COUNT(*) AS n FROM apps WHERE user_id = 1 AND tokens_enc IS NOT NULL",
				)
				.get(),
		).toEqual({ n: 0 });
		// A's own flow still works in A's browser, for A only.
		const aCb = await h.app.fetch(
			req(`/oauth/callback${aFlow.back.search}`, {
				headers: { Cookie: aFlow.cookie },
			}),
		);
		expect(aCb.headers.get("location")).toContain("result=connected");
		expect(h.u1.get(aFlow.app.id)?.status).toBe("connected");
	});

	test("a sign-in whose device was revoked, or whose user was disabled, is refused", async () => {
		const m = mock();
		const h = appHarness();
		const member = user(h, "Member");
		const b = pairDevice(h, { user: member });

		const revoked = await startOAuth(h, m, h.token);
		const owner = h.db
			.query("SELECT id FROM devices WHERE user_id = 1")
			.get() as { id: string };
		h.db
			.query("UPDATE devices SET revoked_at = ? WHERE id = ?")
			.run(h.clock.now, owner.id);
		const cb1 = await h.app.fetch(
			req(`/oauth/callback${revoked.back.search}`, {
				headers: { Cookie: revoked.cookie },
			}),
		);
		expect(cb1.headers.get("location")).toBe("/?result=error#connections");
		expect(h.u1.get(revoked.app.id)?.status).not.toBe("connected");

		const disabled = await startOAuth(h, m, b.token);
		setUserDisabled(h.db, member.id, true);
		const cb2 = await h.app.fetch(
			req(`/oauth/callback${disabled.back.search}`, {
				headers: { Cookie: disabled.cookie },
			}),
		);
		expect(cb2.headers.get("location")).toBe("/?result=error#connections");
		expect(h.apps.forUser(member.id).get(disabled.app.id)?.status).not.toBe(
			"connected",
		);
	});

	test("a provider's error: the starting browser marks the app; elsewhere only the flow ends", async () => {
		const m = mock();
		const h = appHarness();
		const err = (back: URL) =>
			`?state=${encodeURIComponent(back.searchParams.get("state") as string)}&error=access_denied`;
		const stranger = await startOAuth(h, m, h.token);
		const page = await h.app.fetch(
			req(`/oauth/callback${err(stranger.back)}`, {
				headers: { "Accept-Language": "sv" },
			}),
		);
		expect(page.status).toBe(200);
		expect(await page.text()).toContain("Inloggningen slutfördes inte.");
		expect(h.u1.get(stranger.app.id)?.status).toBe("pending");
		expect(
			(await flowStatus(h, h.token, stranger.flow.id)).body?.flow,
		).toMatchObject({ status: "failed", error: "denied" });

		const flow = await startOAuth(h, m, h.token);
		const mine = await h.app.fetch(
			req(`/oauth/callback${err(flow.back)}`, {
				headers: { Cookie: flow.cookie },
			}),
		);
		expect(mine.headers.get("location")).toBe(
			`/?app=${flow.app.id}&result=denied#connections`,
		);
		expect(h.u1.get(flow.app.id)?.status).toBe("error");
	});

	test("tokens are sealed to their user: legacy rows are re-sealed, a row moved to another user does not open", async () => {
		const m = mock({ staticToken: "legacy-token" });
		const h = appHarness();
		const member = user(h, "Member");
		const box = SecretBox.fromEnv(KEY) as SecretBox;
		const t = h.clock.now;
		// A row as the migration leaves it: user 1, sealed with the single-user context.
		h.db
			.query(
				"INSERT INTO apps (user_id, id, name, url, auth, status, tokens_enc, tools, created_at, updated_at, connected_at, aad) VALUES (1, 'familjen', 'Familjen', ?, 'bearer', 'connected', ?, ?, ?, ?, ?, 1)",
			)
			.run(
				m.mcpUrl,
				box.sealJson(
					{ access_token: "legacy-token", token_type: "Bearer" },
					"app:familjen:tokens",
				),
				JSON.stringify(MOCK_TOOLS),
				t,
				t,
				t,
			);
		expect(h.apps.resealLegacy()).toBe(1);
		expect(h.apps.resealLegacy()).toBe(0);
		const row = h.db
			.query("SELECT aad, tokens_enc FROM apps WHERE id = 'familjen'")
			.get() as { aad: number; tokens_enc: string };
		expect(row.aad).toBe(2);
		expect(() => box.open(row.tokens_enc, "app:familjen:tokens")).toThrow(
			SecretBoxError,
		);
		expect(box.openJson(row.tokens_enc, "app:1:familjen:tokens")).toEqual({
			access_token: "legacy-token",
			token_type: "Bearer",
		});
		await h.u1.call("familjen", "list_shopping", {});
		expect(m.calls.map((c) => c.token)).toEqual(["legacy-token"]);

		// Copying the sealed tokens into another user's row gets that user nothing.
		h.db
			.query(
				"INSERT INTO apps (user_id, id, name, url, auth, status, tokens_enc, created_at, updated_at, aad) VALUES (?, 'familjen', 'Familjen', ?, 'bearer', 'connected', ?, ?, ?, 2)",
			)
			.run(member.id, m.mcpUrl, row.tokens_enc, t, t);
		await expect(
			h.apps.forUser(member.id).call("familjen", "list_shopping", {}),
		).rejects.toThrow();
		expect(m.calls.length).toBe(1);
	});
});

describe("OAuth sign-in in another browser context (home-screen web app, native app)", () => {
	test("without the cookie: a confirmation page first, then the app connects to the starting user", async () => {
		const m = mock();
		const h = appHarness();
		const flow = await startOAuth(h, m, h.token);
		expect(flow.flow.returnMode).toBe("web");
		expect((await flowStatus(h, h.token, flow.flow.id)).body?.flow.status).toBe(
			"pending",
		);
		const res = await callback(h, flow.back, {
			"Accept-Language": "sv-SE,en;q=0.5",
		});
		// A strict page of its own: no script; the form posts only here.
		const csp = res.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("form-action 'self'");
		expect(csp).not.toContain("script-src");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
		const page = await confirmForm(res);
		expect(page.html).toContain('lang="sv"');
		expect(page.html).toContain("Koppla Familjen till Springbud?");
		expect(page.html).not.toContain("<script");
		// Nothing exchanged or stored yet; the code is held encrypted only.
		expect(m.accessTokens.size).toBe(0);
		expect(h.u1.get(flow.app.id)?.status).toBe("pending");
		const held = h.db
			.query("SELECT code_enc, confirm_hash FROM oauth_flows")
			.get() as { code_enc: string; confirm_hash: string };
		expect(held.code_enc.startsWith("v1:")).toBe(true);
		expect(held.code_enc).not.toContain(
			flow.back.searchParams.get("code") as string,
		);
		expect(held.confirm_hash).not.toBe(page.token);
		expect(page.token.length).toBeGreaterThanOrEqual(43);
		// The starting device sees the same match code as the page.
		const waiting = (await flowStatus(h, h.token, flow.flow.id)).body?.flow;
		expect(waiting?.status).toBe("needs_confirmation");
		expect(waiting?.matchCode).toMatch(/^[A-HJKMNP-Z2-9]{4}$/);
		expect(page.html).toContain(`<p class="code">${waiting?.matchCode}</p>`);

		const done = await confirmPost(h, { flow: page.flow, token: page.token });
		expect(done.status).toBe(200);
		expect(await done.text()).toContain("Done — return to Springbud");
		expect(h.u1.get(flow.app.id)?.status).toBe("connected");
		expect(m.accessTokens.size).toBe(1);
		expect((await flowStatus(h, h.token, flow.flow.id)).body?.flow.status).toBe(
			"connected",
		);
		expect(
			h.db.query("SELECT code_enc, confirm_hash FROM oauth_flows").get(),
		).toEqual({ code_enc: null, confirm_hash: null });
		// Nothing secret was logged.
		const all = logged.join("\n");
		for (const secret of [page.token, flow.back.searchParams.get("code")])
			expect(all).not.toContain(secret as string);
	});

	test("the confirmation token is single use and only works for its own flow", async () => {
		const m = mock();
		const h = appHarness();
		const x = await startOAuth(h, m, h.token);
		const y = await startOAuth(h, m, h.token, { name: "Other" });
		const px = await confirmForm(await callback(h, x.back));
		const py = await confirmForm(await callback(h, y.back));
		// X's token on Y's flow: refused, and Y is left as it was.
		const swapped = await confirmPost(h, { flow: py.flow, token: px.token });
		expect(swapped.status).toBe(403);
		expect(await swapped.text()).toContain("This confirmation is not valid.");
		expect((await flowStatus(h, h.token, y.flow.id)).body?.flow.status).toBe(
			"needs_confirmation",
		);
		// A missing or made-up token, or an unknown flow: refused.
		expect((await confirmPost(h, { flow: py.flow })).status).toBe(403);
		expect(
			(await confirmPost(h, { flow: "nope", token: py.token })).status,
		).toBe(400);
		// Another site's form cannot post it.
		const foreign = await confirmPost(
			h,
			{ flow: py.flow, token: py.token },
			{ Origin: "https://evil.example" },
		);
		expect(foreign.status).toBe(403);
		expect(m.accessTokens.size).toBe(0);
		// Once each, then never again.
		expect(
			(await confirmPost(h, { flow: px.flow, token: px.token })).status,
		).toBe(200);
		expect(
			(await confirmPost(h, { flow: py.flow, token: py.token })).status,
		).toBe(200);
		const replay = await confirmPost(h, { flow: px.flow, token: px.token });
		expect(replay.status).toBe(410);
		expect(m.accessTokens.size).toBe(2);
		expect(h.u1.get(x.app.id)?.status).toBe("connected");
		expect(h.u1.get(y.app.id)?.status).toBe("connected");
		// The callback after a confirmation page cannot be used again either.
		expect((await callback(h, x.back)).status).toBe(410);
	});

	test("unknown, reused and expired sign-ins get a clear page", async () => {
		const m = mock();
		const h = appHarness();
		const unknown = await h.app.fetch(
			req("/oauth/callback?state=made-up&code=abc", {
				headers: { "Accept-Language": "en" },
			}),
		);
		expect(unknown.status).toBe(400);
		expect(await unknown.text()).toContain("This sign-in link is not valid.");
		expect((await callback(h, new URL("https://x/?code=a"))).status).toBe(400);

		// Expired before the provider sent the user back.
		const late = await startOAuth(h, m, h.token);
		h.clock.now += 11 * 60_000;
		const expired = await callback(h, late.back);
		expect(expired.status).toBe(410);
		expect(await expired.text()).toContain("This sign-in link has expired.");
		expect(
			(await flowStatus(h, h.token, late.flow.id)).body?.flow,
		).toMatchObject({ status: "failed", error: "expired" });

		// The confirmation page expires too.
		const slow = await startOAuth(h, m, h.token);
		const page = await confirmForm(await callback(h, slow.back));
		h.clock.now += 6 * 60_000;
		expect(
			(await flowStatus(h, h.token, slow.flow.id)).body?.flow,
		).toMatchObject({ status: "failed", error: "expired" });
		const gone = await confirmPost(h, { flow: page.flow, token: page.token });
		expect(gone.status).toBe(410);
		expect(await gone.text()).toContain("expired");
		expect(m.accessTokens.size).toBe(0);
		expect(h.u1.get(slow.app.id)?.status).not.toBe("connected");

		// Cancelling connects nothing.
		const no = await startOAuth(h, m, h.token);
		const noPage = await confirmForm(await callback(h, no.back));
		const cancelled = await confirmPost(h, {
			flow: noPage.flow,
			token: noPage.token,
			action: "cancel",
		});
		expect(await cancelled.text()).toContain("Nothing was connected.");
		expect(h.u1.get(no.app.id)?.status).not.toBe("connected");
		expect(m.accessTokens.size).toBe(0);
	});

	test("a revoked device or disabled user is refused, also between the page and the confirmation", async () => {
		const m = mock();
		const h = appHarness();
		const member = user(h, "Member");
		const b = pairDevice(h, { user: member });

		const before = await startOAuth(h, m, b.token);
		setUserDisabled(h.db, member.id, true);
		expect((await callback(h, before.back)).status).toBe(403);
		setUserDisabled(h.db, member.id, false);

		const between = await startOAuth(h, m, b.token);
		const page = await confirmForm(await callback(h, between.back));
		h.db
			.query("UPDATE devices SET revoked_at = ? WHERE id = ?")
			.run(h.clock.now, b.device.id);
		const res = await confirmPost(h, { flow: page.flow, token: page.token });
		expect(res.status).toBe(403);
		expect(await res.text()).toContain("no longer paired");
		expect(h.apps.forUser(member.id).get(between.app.id)?.status).not.toBe(
			"connected",
		);
		expect(m.accessTokens.size).toBe(0);
	});

	test("the status of a sign-in answers only the device that started it", async () => {
		const m = mock();
		const h = appHarness();
		const flow = await startOAuth(h, m, h.token);
		const sameUser = pairDevice(h, { user: getUser(h.db, 1) as User });
		const other = pairDevice(h, { user: user(h, "Member") });
		expect((await flowStatus(h, h.token, flow.flow.id)).status).toBe(200);
		expect((await flowStatus(h, sameUser.token, flow.flow.id)).status).toBe(
			404,
		);
		expect((await flowStatus(h, other.token, flow.flow.id)).status).toBe(404);
		expect((await flowStatus(h, h.token, "unknown")).status).toBe(404);
		expect(
			(await h.app.fetch(req(`/v1/oauth/flows/${flow.flow.id}`))).status,
		).toBe(401);
	});

	test("native sign-ins return only to the configured return URL", async () => {
		const m = mock();
		const h = appHarness();
		await expect(
			h.app
				.fetch(
					req("/v1/apps", {
						token: h.token,
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							url: m.mcpUrl,
							returnMode: "https://evil.example",
						}),
					}),
				)
				.then((r) => r.status),
		).resolves.toBe(400);
		// A caller-supplied URL is ignored: only the configured one is ever used.
		const flow = await startOAuth(h, m, h.token, {
			returnMode: "native",
			returnUrl: "https://evil.example/steal",
			redirect_uri: "https://evil.example/steal",
		});
		expect(flow.flow.returnMode).toBe("native");
		const res = await callback(h, flow.back);
		expect(res.headers.get("content-security-policy")).toContain(
			"form-action 'self' springbud:",
		);
		const page = await confirmForm(res);
		const done = await confirmPost(h, {
			flow: page.flow,
			token: page.token,
			returnUrl: "https://evil.example/steal",
		});
		expect(done.status).toBe(303);
		expect(done.headers.get("location")).toBe(
			`springbud://oauth-complete?flow=${flow.flow.id}&status=connected`,
		);
		expect(h.u1.get(flow.app.id)?.status).toBe("connected");

		// A failure goes back to the app too, without anything secret in the URL.
		const denied = await startOAuth(h, m, h.token, {
			returnMode: "native",
			name: "Other",
		});
		const state = denied.back.searchParams.get("state") as string;
		const back = await h.app.fetch(
			req(
				`/oauth/callback?state=${encodeURIComponent(state)}&error=access_denied`,
			),
		);
		expect(back.status).toBe(302);
		expect(back.headers.get("location")).toBe(
			`springbud://oauth-complete?flow=${denied.flow.id}&status=failed`,
		);

		// A configured https return URL (universal link) is used as is.
		const h2 = appHarness({ appReturnUrl: "https://app.example/oauth-done" });
		const f2 = await startOAuth(h2, m, h2.token, { returnMode: "native" });
		const r2 = await callback(h2, f2.back);
		expect(r2.headers.get("content-security-policy")).toContain(
			"form-action 'self' https://app.example",
		);
		const p2 = await confirmForm(r2);
		const d2 = await confirmPost(h2, { flow: p2.flow, token: p2.token });
		expect(d2.headers.get("location")).toBe(
			`https://app.example/oauth-done?flow=${f2.flow.id}&status=connected`,
		);
	});

	test("APP_RETURN_URL takes an app scheme or https only", () => {
		expect(testEnv().APP_RETURN_URL).toBe("springbud://oauth-complete");
		expect(
			testEnv({ APP_RETURN_URL: "https://app.example/done" }).APP_RETURN_URL,
		).toBe("https://app.example/done");
		for (const bad of [
			"javascript:alert(1)",
			"data:text/html,x",
			"http://app.example/done",
			"springbud://oauth-complete?x=1",
			"springbud://oauth-complete#x",
			"not a url",
		])
			expect(() => testEnv({ APP_RETURN_URL: bad })).toThrow(/APP_RETURN_URL/);
	});
});

describe("approval gating", () => {
	test("destructive or unannotated write tools wait; read-only and safe writes run", () => {
		const [add, list, clear, mystery] = MOCK_TOOLS as [
			never,
			never,
			never,
			never,
		];
		expect(toolGate(list)).toBeNull();
		expect(toolGate(add)).toBeNull();
		expect(toolGate(clear)).toBe("destructive");
		expect(toolGate(mystery)).toBe("unknown");
	});

	test("the risk backstop applies to write tools too", async () => {
		const m = mock({ staticToken: "t" });
		const h = appHarness();
		const { app } = await h.u1.add({
			url: m.mcpUrl,
			name: "Familjen",
			token: "t",
		});
		const add = MOCK_TOOLS[0] as never;
		const list = MOCK_TOOLS[1] as never;
		expect(
			h.u1.approvalReason(app.id, add, { items: ["smör"] }, "lägg till smör"),
		).toBeNull();
		expect(
			h.u1.approvalReason(
				app.id,
				add,
				{ items: ["x"] },
				"mejla Anna och lägg till x",
			),
		).toMatch(/messages_others/);
		expect(h.u1.approvalReason(app.id, list, {}, "mejla Anna")).toBeNull();
	});
});

describe("local MCP proxy", () => {
	async function rpc(
		proxy: ReturnType<typeof createProxy>,
		token: string | null,
		body: unknown,
		headers = {},
	) {
		const res = await proxy.fetch(
			new Request("http://127.0.0.1:3311/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(token ? { Authorization: `Bearer ${token}` } : {}),
					...headers,
				},
				body: JSON.stringify(body),
			}),
		);
		return {
			status: res.status,
			body:
				res.status === 200
					? // biome-ignore lint/suspicious/noExplicitAny: JSON-RPC test payloads
						((await res.json()) as Record<string, any>)
					: null,
		};
	}

	test("per-run token, per-target allowlist, approval queue, expiry", async () => {
		const m = mock({ staticToken: "t" });
		const h = appHarness({ targets: [CLAUDE, CODEX] });
		const { app } = await h.u1.add({
			url: m.mcpUrl,
			name: "Familjen",
			token: "t",
		});
		h.u1.setPermission(app.id, "claude", ["list_shopping", "clear_list"]);
		h.u1.setPermission(app.id, "codex", []);
		const proxy = createProxy(h.apps);

		// No app tools for codex: no run token at all.
		expect(
			h.u1.openRun({
				noteId: "n",
				targetId: "codex",
				transcript: "",
				timeoutMs: 1000,
			}),
		).toBeNull();

		const run = h.u1.openRun({
			noteId: "n1",
			targetId: "claude",
			transcript: "rensa listan",
			timeoutMs: 60_000,
		});
		expect(run?.token).toMatch(/^sbr_/);
		const token = run?.token as string;

		expect(
			(await rpc(proxy, null, { jsonrpc: "2.0", id: 1, method: "tools/list" }))
				.status,
		).toBe(401);
		expect(
			(
				await rpc(proxy, "sbr_wrong", {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
				})
			).status,
		).toBe(401);
		// Never through the public tunnel.
		expect(
			(
				await rpc(
					proxy,
					token,
					{ jsonrpc: "2.0", id: 1, method: "tools/list" },
					{ "CF-Connecting-IP": "1.2.3.4" },
				)
			).status,
		).toBe(403);

		const init = await rpc(proxy, token, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18" },
		});
		expect(init.body?.result.protocolVersion).toBe("2025-06-18");
		const list = await rpc(proxy, token, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
		});
		expect(
			list.body?.result.tools.map((t: { name: string }) => t.name),
		).toEqual([`${app.id}__list_shopping`, `${app.id}__clear_list`]);

		// Allowed read-only tool: runs.
		const read = await rpc(proxy, token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: `${app.id}__list_shopping`, arguments: {} },
		});
		expect(read.body?.result.content[0].text).toBe("ran list_shopping {}");
		// Not on the allowlist: refused, never reaches the app.
		const denied = await rpc(proxy, token, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: `${app.id}__add_shopping_items`,
				arguments: { items: ["x"] },
			},
		});
		expect(denied.body?.result.isError).toBe(true);
		// Destructive: queued for approval, not run.
		const queued = await rpc(proxy, token, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: `${app.id}__clear_list`, arguments: { confirm: true } },
		});
		expect(queued.body?.result.content[0].text).toMatch(/approval/);
		expect(m.calls.map((c) => c.name)).toEqual(["list_shopping"]);

		// Closing the run revokes the token and hands over the queued calls.
		const blocked = run?.close();
		expect(blocked).toEqual([
			{
				app: app.id,
				tool: "clear_list",
				args: { confirm: true },
				reason: expect.stringContaining("delete"),
			},
		]);
		expect(
			(await rpc(proxy, token, { jsonrpc: "2.0", id: 6, method: "tools/list" }))
				.status,
		).toBe(401);

		// Without the proxy (port busy), runs get no app endpoint.
		h.apps.proxyUp = false;
		expect(
			h.u1.openRun({
				noteId: "n3",
				targetId: "claude",
				transcript: "",
				timeoutMs: 1000,
			}),
		).toBeNull();
		h.apps.proxyUp = true;

		// Expiry: timeout + 30 s.
		const short = h.u1.openRun({
			noteId: "n2",
			targetId: "claude",
			transcript: "",
			timeoutMs: 10_000,
		});
		h.clock.now += 41_000;
		expect(
			(
				await rpc(proxy, short?.token as string, {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
				})
			).status,
		).toBe(401);
	});

	test("an agent run's queued call makes the note wait; approving runs exactly that call", async () => {
		const m = mock({ staticToken: "t" });
		const h = appHarness();
		const { app } = await h.u1.add({
			url: m.mcpUrl,
			name: "Familjen",
			token: "t",
		});
		const proxy = createProxy(h.apps);
		h.model.route = () => ({
			content: null,
			toolCalls: [
				toolCall("handoff_claude", {
					instruction: "Gör iordning inköpslistan",
					risk: "none",
				}),
			],
		});
		h.runner.during = async (input) => {
			expect(input.apps?.url).toBe("http://127.0.0.1:3311/mcp");
			await rpc(proxy, input.apps?.token as string, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: `${app.id}__clear_list`, arguments: { list: "main" } },
			});
		};
		h.runner.output = "Clearing the list is waiting for your approval.";
		const id = await addNote(h, "Gör iordning inköpslistan inför helgen");
		const note = getNote(h.db, id);
		expect(note?.status).toBe("needs_approval");
		expect(m.calls).toEqual([]);
		const token = h.runner.inputs[0]?.apps?.token as string;
		expect(
			(await rpc(proxy, token, { jsonrpc: "2.0", id: 1, method: "tools/list" }))
				.status,
		).toBe(401);

		h.pipeline.approve(id);
		await h.pipeline.idle();
		expect(m.calls.map((c) => [c.name, c.args])).toEqual([
			["clear_list", { list: "main" }],
		]);
		const done = getNote(h.db, id);
		expect(done?.status).toBe("done");
		expect(done?.result).toContain("ran clear_list");
	});
});

describe("router: direct app tool vs hand-off", () => {
	test("the prompt states the rule", async () => {
		const m = mock({ staticToken: "t" });
		const h = appHarness();
		await h.u1.add({
			preset: undefined,
			url: m.mcpUrl,
			name: "Familjen",
			token: "t",
		});
		h.model.route = () => ({ content: "Ok.", toolCalls: [] });
		await addNote(h, "hej");
		const call = h.model.calls.find((c) => c.tools.length);
		expect(call?.system).toMatch(
			/single, simple action or lookup that one app tool does by itself/,
		);
		expect(call?.system).toMatch(/several steps, planning, research/);
		expect(call?.tools).toContain("handoff_claude");
		expect(call?.tools).toContain("app_familjen__add_shopping_items");
	});

	test("'lägg till smör på inköpslistan' calls the app tool directly, then replies", async () => {
		const m = mock({ staticToken: "t" });
		const h = appHarness();
		await h.u1.add({ url: m.mcpUrl, name: "Familjen", token: "t" });
		// A scripted model that follows the rule: one simple action → the app tool.
		h.model.route = (user, ctx) => {
			const toolMsg = ctx.messages.find((x) => x.role === "tool");
			if (toolMsg) {
				expect(String(toolMsg.content)).toContain("<tool_output>");
				return { content: "Lade till smör på inköpslistan.", toolCalls: [] };
			}
			if (
				/smör/.test(user) &&
				ctx.tools.includes("app_familjen__add_shopping_items")
			)
				return {
					content: null,
					toolCalls: [
						toolCall("app_familjen__add_shopping_items", { items: ["smör"] }),
					],
				};
			return {
				content: null,
				toolCalls: [
					toolCall("handoff_claude", { instruction: user, risk: "none" }),
				],
			};
		};
		const id = await addNote(h, "Lägg till smör på inköpslistan");
		const note = getNote(h.db, id);
		expect(note?.status).toBe("done");
		expect(note?.target_id).toBe("router");
		expect(note?.summary).toBe("Lade till smör på inköpslistan.");
		expect(m.calls).toEqual([
			{ name: "add_shopping_items", args: { items: ["smör"] }, token: "t" },
		]);
		expect(h.runner.inputs).toEqual([]);
	});

	test("open-ended work is handed off, with the run's app endpoint", async () => {
		const m = mock({ staticToken: "t" });
		const h = appHarness();
		await h.u1.add({ url: m.mcpUrl, name: "Familjen", token: "t" });
		h.model.route = (user) => ({
			content: null,
			toolCalls: [
				toolCall("handoff_claude", { instruction: user, risk: "none" }),
			],
		});
		const id = await addNote(
			h,
			"Planera veckans middagar och lägg det som behövs på inköpslistan",
		);
		expect(getNote(h.db, id)?.status).toBe("done");
		expect(h.runner.inputs[0]?.apps?.token).toMatch(/^sbr_/);
		expect(m.calls).toEqual([]);
	});

	test("a destructive direct call waits for approval and then runs exactly as approved", async () => {
		const m = mock({ staticToken: "t" });
		const h = appHarness();
		await h.u1.add({ url: m.mcpUrl, name: "Familjen", token: "t" });
		h.model.route = (_user, ctx) =>
			ctx.messages.some((x) => x.role === "tool")
				? { content: "Done.", toolCalls: [] }
				: {
						content: null,
						toolCalls: [toolCall("app_familjen__clear_list", {})],
					};
		const id = await addNote(h, "Töm inköpslistan");
		const waiting = getNote(h.db, id);
		expect(waiting?.status).toBe("needs_approval");
		expect(waiting?.approval_reason).toMatch(/delete or overwrite/);
		expect(m.calls).toEqual([]);
		const view = await h.app.fetch(
			req(`/v1/notes/${id}`, { token: (h as AppHarness).token }),
		);
		expect(((await view.json()) as { actions: unknown }).actions).toEqual([
			{ app: "familjen", tool: "clear_list", args: {} },
		]);
		h.pipeline.approve(id);
		await h.pipeline.idle();
		expect(m.calls.map((c) => c.name)).toEqual(["clear_list"]);
		expect(getNote(h.db, id)?.status).toBe("done");
	});

	test("without apps the router behaves as before", async () => {
		const h = harness();
		h.model.route = () => ({ content: "Hej!", toolCalls: [] });
		const d = await route(h.model, testEnv(), {
			transcript: "hej",
			language: null,
			targets: [CLAUDE],
			requestedTarget: null,
		});
		expect(d).toEqual({ kind: "reply", text: "Hej!", steps: [] });
	});
});

describe("agent CLI wiring", () => {
	const apps = { url: "http://127.0.0.1:3311/mcp", token: "sbr_runtoken" };

	test("claude gets the proxy through the launcher's config file and may use its tools", () => {
		const args = buildClaudeArgs(
			CLAUDE as never,
			{ id: "s", resume: false },
			apps,
		);
		const i = args.indexOf("--mcp-config");
		// A placeholder the launcher replaces with a file in the user's home: no token in argv.
		expect(args[i + 1]).toBe("@springbud-apps:http://127.0.0.1:3311/mcp");
		expect(args.join(" ")).not.toContain("sbr_runtoken");
		expect(args).toContain("mcp__springbud");
		expect(args).not.toContain("--strict-mcp-config");
		expect(
			buildClaudeArgs(CLAUDE as never, { id: "s", resume: false }),
		).not.toContain("--mcp-config");
	});

	test("codex gets the proxy URL in config and the token in its environment", () => {
		const args = buildCodexArgs(CODEX as never, null, apps);
		expect(args).toContain(
			'mcp_servers.springbud.url="http://127.0.0.1:3311/mcp"',
		);
		expect(args).toContain(
			`mcp_servers.springbud.bearer_token_env_var="${APPS_TOKEN_ENV}"`,
		);
		expect(args.join(" ")).not.toContain("sbr_runtoken");
		const launch: Launch = {
			isolation: "accounts",
			launcher: "/usr/local/libexec/springbud-agent",
			homeRoot: "/agent-home",
			workspaceRoot: "/workspace",
			cliDir: "/opt/agent-cli",
			timeZone: "UTC",
		};
		const runner = new CodexRunner(CODEX as never, { launch, timeoutMs: 1000 });
		const spec = runner.spec(
			{
				noteId: "n",
				createdAt: "",
				transcript: "x",
				instruction: "x",
				language: null,
				mode: "fresh" as never,
				conversation: { key: "k", sessionRef: null } as never,
				user: { id: 2, name: "B", account: agentAccount(2, launch) },
				apps,
			},
			null,
		);
		// The launcher puts it in Codex's environment; the argv never has it.
		expect(spec.appsToken).toBe("sbr_runtoken");
		expect(spec.args.join(" ")).not.toContain("sbr_runtoken");
		expect(spec.workdir).toBe("/workspace/u2/codex");
		expect(spec.args[spec.args.indexOf("-C") + 1]).toBe("/workspace/u2/codex");
		expect(spec.account.name).toBe("sb-u2");
		expect(spec.stdin).toContain('MCP server "springbud"');
	});

	test("names stay within tool-name limits", () => {
		const long = exposedName("app_", "familjen", "x".repeat(80), 64);
		expect(long.length).toBe(64);
		expect(long).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(exposedName("app_", "familjen", "x".repeat(80), 64)).toBe(long);
		expect(exposedName("app_", "familjen", "y".repeat(80), 64)).not.toBe(long);
	});

	test("no app source file reads the agent CLIs' credentials", () => {
		const dir = join(import.meta.dir, "..", "src", "apps");
		for (const f of readdirSync(dir))
			expect(readFileSync(join(dir, f), "utf8")).not.toMatch(
				/\.credentials\.json|auth\.json|\.codex\//,
			);
	});
});
