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
import { AppGateway, exposedName, toolGate } from "../src/apps/gateway.ts";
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
import { createPairingCode, redeemPairingCode } from "../src/auth/tokens.ts";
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
import {
	type Harness,
	harness,
	req,
	target,
	testEnv,
	toolCall,
} from "./helpers.ts";
import { MOCK_TOOLS, type Mock, startMock } from "./mock-mcp.ts";

const KEY = "11".repeat(32);
const CLAUDE = target({
	id: "claude",
	kind: "claude_code",
	description: "General agent: research, planning, multi-step work",
	workdir: "/tmp",
});
const CODEX = target({
	id: "codex",
	kind: "codex",
	description: "Coding agent",
	workdir: "/tmp",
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

/** A harness with connected apps, whose clock the mock server shares. */
function appHarness(
	opts: { targets?: TargetConfig[]; source?: Record<string, string> } = {},
): Harness & { apps: AppGateway } {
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
				now: () => clock.now,
			}),
	});
	return h as Harness & { apps: AppGateway };
}

function adminToken(h: Harness): string {
	const res = redeemPairingCode(
		h.db,
		createPairingCode(h.db, "admin", 10, Date.now(), true).code,
		undefined,
	);
	return res?.token as string;
}

/** Connects the mock app through the real flow: discovery, DCR, consent (PKCE), callback. */
async function connectOAuth(
	h: Harness & { apps: AppGateway },
	m: Mock,
	token: string,
) {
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
	// The user consents at the provider, which redirects back to the callback.
	const consent = await fetch(authorizeUrl, { redirect: "manual" });
	expect(consent.status).toBe(302);
	const back = new URL(consent.headers.get("location") as string);
	expect(back.origin + back.pathname).toBe(
		"https://springbud.example/oauth/callback",
	);
	const cb = await h.app.fetch(req(`/oauth/callback${back.search}`));
	return { app, authorizeUrl, back, cb };
}

async function addNote(h: Harness, transcript: string): Promise<string> {
	const { note } = insertNote(
		h.db,
		{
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
		const token = adminToken(h);
		logged.length = 0;

		const { app, back, cb } = await connectOAuth(h, m, token);
		expect(cb.status).toBe(302);
		expect(cb.headers.get("location")).toBe(
			`/?app=${app.id}&result=connected#connections`,
		);
		expect(m.registered[0]?.redirect_uris).toEqual([
			"https://springbud.example/oauth/callback",
		]);

		const view = h.apps.get(app.id);
		expect(view?.status).toBe("connected");
		expect(view?.tools.map((t) => t.name)).toEqual(
			MOCK_TOOLS.map((t) => t.name),
		);
		expect(view?.scopes).toEqual(["shopping:read", "shopping:write"]);
		expect(view?.permissions).toEqual({ router: "*", claude: "*" });

		// The state is single use.
		const again = await h.app.fetch(req(`/oauth/callback${back.search}`));
		expect(again.headers.get("location")).toBe("/?result=error#connections");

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
		expect(h.db.query("SELECT COUNT(*) AS n FROM oauth_flows").get()).toEqual({
			n: 0,
		});

		// A call goes through with the access token.
		const res = await h.apps.call(app.id, "list_shopping", {});
		expect(res.content[0]?.text).toBe("ran list_shopping {}");
		expect(m.calls.at(-1)?.token).toBe(access as string);
		expect(h.apps.get(app.id)?.lastUsedAt).not.toBeNull();

		// Near expiry: refreshed before the call (and the refresh token rotates).
		h.clock.now += 590_000;
		await h.apps.call(app.id, "list_shopping", {});
		expect(m.refreshes).toBe(1);
		expect(m.calls.at(-1)?.token).not.toBe(access as string);

		// Revoked server-side: a 401 triggers one refresh and a retry.
		m.revokeAccess();
		await h.apps.call(app.id, "list_shopping", {});
		expect(m.refreshes).toBe(2);

		// A refresh token that stops working: the app asks to be connected again.
		m.revokeAccess();
		m.refreshTokens.clear();
		await expect(h.apps.call(app.id, "list_shopping", {})).rejects.toThrow(
			/connected again|not connected/,
		);
		expect(h.apps.get(app.id)?.status).toBe("needs_auth");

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
		const res = await h.apps.add({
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
		await h.apps.call(res.app.id, "list_shopping", {});
		expect(m.calls[0]?.token).toBe("pat-secret-123");

		await expect(h.apps.connect(res.app.id, "wrong-token")).rejects.toThrow();
		expect(h.apps.get(res.app.id)?.status).toBe("needs_auth");
	});

	test("a server without registration needs a configured client", async () => {
		const m = mock({ dcr: false });
		const h = appHarness();
		await expect(
			h.apps.add({ url: m.mcpUrl, name: "Slackish" }),
		).rejects.toThrow(/OAUTH_CLIENT_ID_SLACKISH/);
		const withClient = appHarness({
			source: { OAUTH_CLIENT_ID_SLACKISH: "env-client" },
		});
		const res = await withClient.apps.add({ url: m.mcpUrl, name: "Slackish" });
		expect(
			new URL(res.authorizeUrl as string).searchParams.get("client_id"),
		).toBe("env-client");
	});

	test("admin only, and presets are listed", async () => {
		const h = appHarness();
		adminToken(h); // the first device is the admin
		const other = redeemPairingCode(
			h.db,
			createPairingCode(h.db, "b", 10).code,
			undefined,
		)?.token as string;
		expect((await h.app.fetch(req("/v1/apps", { token: other }))).status).toBe(
			403,
		);
		const res = await h.app.fetch(
			req("/v1/apps/presets", { token: adminToken(h) }),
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
		const { app } = await h.apps.add({
			url: m.mcpUrl,
			name: "Familjen",
			token: "t",
		});
		const add = MOCK_TOOLS[0] as never;
		const list = MOCK_TOOLS[1] as never;
		expect(
			h.apps.approvalReason(app.id, add, { items: ["smör"] }, "lägg till smör"),
		).toBeNull();
		expect(
			h.apps.approvalReason(
				app.id,
				add,
				{ items: ["x"] },
				"mejla Anna och lägg till x",
			),
		).toMatch(/messages_others/);
		expect(h.apps.approvalReason(app.id, list, {}, "mejla Anna")).toBeNull();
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
		const { app } = await h.apps.add({
			url: m.mcpUrl,
			name: "Familjen",
			token: "t",
		});
		h.apps.setPermission(app.id, "claude", ["list_shopping", "clear_list"]);
		h.apps.setPermission(app.id, "codex", []);
		const proxy = createProxy(h.apps);

		// No app tools for codex: no run token at all.
		expect(
			h.apps.openRun({
				noteId: "n",
				targetId: "codex",
				transcript: "",
				timeoutMs: 1000,
			}),
		).toBeNull();

		const run = h.apps.openRun({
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
			h.apps.openRun({
				noteId: "n3",
				targetId: "claude",
				transcript: "",
				timeoutMs: 1000,
			}),
		).toBeNull();
		h.apps.proxyUp = true;

		// Expiry: timeout + 30 s.
		const short = h.apps.openRun({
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
		const { app } = await h.apps.add({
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
		await h.apps.add({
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
		await h.apps.add({ url: m.mcpUrl, name: "Familjen", token: "t" });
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
		await h.apps.add({ url: m.mcpUrl, name: "Familjen", token: "t" });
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
		await h.apps.add({ url: m.mcpUrl, name: "Familjen", token: "t" });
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
			req(`/v1/notes/${id}`, { token: adminToken(h) }),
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

	test("claude gets the proxy as inline MCP config and may use its tools", () => {
		const args = buildClaudeArgs(
			CLAUDE as never,
			{ id: "s", resume: false },
			apps,
		);
		const i = args.indexOf("--mcp-config");
		const config = JSON.parse(args[i + 1] as string);
		expect(config).toEqual({
			mcpServers: {
				springbud: {
					type: "http",
					url: apps.url,
					headers: { Authorization: "Bearer sbr_runtoken" },
				},
			},
		});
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
		const runner = new CodexRunner(CODEX as never, {
			bin: "codex",
			agentHome: "/h",
			timeZone: "UTC",
			timeoutMs: 1000,
		});
		const spec = runner.spec(
			{
				noteId: "n",
				createdAt: "",
				transcript: "x",
				instruction: "x",
				language: null,
				mode: "fresh" as never,
				conversation: { key: "k", sessionRef: null } as never,
				apps,
			},
			null,
		);
		expect(spec.env[APPS_TOKEN_ENV]).toBe("sbr_runtoken");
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
