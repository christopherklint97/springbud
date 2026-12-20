// A local MCP server with its own OAuth 2.1 authorization server: protected resource metadata,
// authorization server metadata, dynamic client registration, PKCE-checked authorization codes,
// rotating refresh tokens, and a few tools with different hints. Used for real round trips.
import type { ToolInfo } from "../src/apps/mcp-client.ts";

export const MOCK_TOOLS: ToolInfo[] = [
	{
		name: "add_shopping_items",
		title: "Add shopping items",
		description: "Add items to the family shopping list.",
		inputSchema: {
			type: "object",
			properties: { items: { type: "array", items: { type: "string" } } },
			required: ["items"],
		},
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
	{
		name: "list_shopping",
		description: "List the shopping list.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: "clear_list",
		description: "Remove every item from the shopping list.",
		inputSchema: { type: "object", properties: {} },
		annotations: { destructiveHint: true },
	},
	{
		name: "mystery",
		description: "Does something; says nothing about it.",
		inputSchema: { type: "object", properties: {} },
	},
];

export type MockOptions = {
	/** Advertise dynamic client registration. */
	dcr?: boolean;
	/** Require this static bearer token instead of OAuth. */
	staticToken?: string;
	/** Access token lifetime, seconds. */
	expiresIn?: number;
	now?: () => number;
};

export type Mock = {
	url: string;
	mcpUrl: string;
	stop: () => void;
	/** tools/call requests received, in order. */
	calls: { name: string; args: Record<string, unknown>; token: string }[];
	/** Every request's Authorization header and body, to check what was sent. */
	requests: { path: string; auth: string | null; body: string }[];
	registered: { client_id: string; redirect_uris: string[] }[];
	/** Server-side revocation of the current access tokens. */
	revokeAccess: () => void;
	refreshes: number;
	accessTokens: Set<string>;
	refreshTokens: Set<string>;
};

function b64url(bytes: ArrayBuffer | Uint8Array): string {
	return Buffer.from(bytes as Uint8Array).toString("base64url");
}

export function startMock(o: MockOptions = {}): Mock {
	const now = o.now ?? Date.now;
	const codes = new Map<
		string,
		{
			client: string;
			challenge: string;
			redirect: string;
			resource: string | null;
			scope: string | null;
		}
	>();
	const access = new Map<string, number>();
	const refresh = new Set<string>();
	const sessions = new Set<string>();
	const mock: Mock = {
		url: "",
		mcpUrl: "",
		stop: () => {},
		calls: [],
		requests: [],
		registered: [],
		revokeAccess: () => access.clear(),
		refreshes: 0,
		accessTokens: new Set(),
		refreshTokens: refresh,
	};
	const issue = () => {
		const a = `at_${b64url(crypto.getRandomValues(new Uint8Array(12)))}`;
		const r = `rt_${b64url(crypto.getRandomValues(new Uint8Array(12)))}`;
		access.set(a, now() + (o.expiresIn ?? 3600) * 1000);
		mock.accessTokens.add(a);
		refresh.add(r);
		return Response.json({
			access_token: a,
			token_type: "Bearer",
			expires_in: o.expiresIn ?? 3600,
			refresh_token: r,
			scope: "shopping:read shopping:write",
		});
	};
	const oauthError = (error: string, status = 400) =>
		Response.json({ error }, { status });

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const u = new URL(req.url);
			const base = `http://${u.host}`;
			const body = req.method === "POST" ? await req.text() : "";
			mock.requests.push({
				path: u.pathname,
				auth: req.headers.get("authorization"),
				body,
			});
			if (u.pathname === "/.well-known/oauth-protected-resource/mcp")
				return Response.json({
					resource: `${base}/mcp`,
					authorization_servers: [base],
					scopes_supported: ["shopping:read", "shopping:write"],
				});
			if (u.pathname === "/.well-known/oauth-authorization-server")
				return Response.json({
					issuer: base,
					authorization_endpoint: `${base}/authorize`,
					token_endpoint: `${base}/token`,
					...(o.dcr !== false
						? { registration_endpoint: `${base}/register` }
						: {}),
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			if (u.pathname === "/register" && req.method === "POST") {
				const reg = JSON.parse(body) as { redirect_uris: string[] };
				const client_id = `client_${mock.registered.length + 1}`;
				mock.registered.push({ client_id, redirect_uris: reg.redirect_uris });
				return Response.json(
					{ client_id, redirect_uris: reg.redirect_uris },
					{ status: 201 },
				);
			}
			if (u.pathname === "/authorize") {
				const q = u.searchParams;
				const client = q.get("client_id") ?? "";
				const redirect = q.get("redirect_uri") ?? "";
				const reg = mock.registered.find((r) => r.client_id === client);
				if (!reg?.redirect_uris.includes(redirect))
					return new Response("bad client or redirect", { status: 400 });
				if (
					q.get("code_challenge_method") !== "S256" ||
					!q.get("code_challenge")
				)
					return new Response("PKCE required", { status: 400 });
				if (q.get("response_type") !== "code")
					return new Response("bad response_type", { status: 400 });
				const code = `code_${b64url(crypto.getRandomValues(new Uint8Array(12)))}`;
				codes.set(code, {
					client,
					challenge: q.get("code_challenge") as string,
					redirect,
					resource: q.get("resource"),
					scope: q.get("scope"),
				});
				const back = new URL(redirect);
				back.searchParams.set("code", code);
				back.searchParams.set("state", q.get("state") ?? "");
				return new Response(null, {
					status: 302,
					headers: { Location: back.toString() },
				});
			}
			if (u.pathname === "/token" && req.method === "POST") {
				const f = new URLSearchParams(body);
				if (f.get("resource") !== `${base}/mcp`)
					return oauthError("invalid_target");
				if (f.get("grant_type") === "authorization_code") {
					const c = codes.get(f.get("code") ?? "");
					codes.delete(f.get("code") ?? "");
					if (!c) return oauthError("invalid_grant");
					const challenge = b64url(
						new Bun.CryptoHasher("sha256")
							.update(f.get("code_verifier") ?? "")
							.digest(),
					);
					if (
						challenge !== c.challenge ||
						f.get("client_id") !== c.client ||
						f.get("redirect_uri") !== c.redirect ||
						c.resource !== `${base}/mcp`
					)
						return oauthError("invalid_grant");
					return issue();
				}
				if (f.get("grant_type") === "refresh_token") {
					const r = f.get("refresh_token") ?? "";
					if (!refresh.has(r)) return oauthError("invalid_grant");
					refresh.delete(r); // rotation
					mock.refreshes++;
					return issue();
				}
				return oauthError("unsupported_grant_type");
			}
			if (u.pathname === "/mcp" && req.method === "POST") {
				const auth = req.headers.get("authorization") ?? "";
				const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
				const ok = o.staticToken
					? token === o.staticToken
					: (access.get(token) ?? 0) > now();
				if (!ok)
					return new Response("unauthorized", {
						status: 401,
						headers: {
							"WWW-Authenticate": o.staticToken
								? 'Bearer realm="mock"'
								: `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="shopping:read shopping:write"`,
						},
					});
				const msg = JSON.parse(body) as {
					id?: number;
					method: string;
					params?: Record<string, unknown>;
				};
				if (msg.method === "initialize") {
					const sid = crypto.randomUUID();
					sessions.add(sid);
					return Response.json(
						{
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								protocolVersion: "2025-06-18",
								capabilities: { tools: {} },
								serverInfo: { name: "mock", version: "1" },
							},
						},
						{ headers: { "Mcp-Session-Id": sid } },
					);
				}
				const sid = req.headers.get("mcp-session-id") ?? "";
				if (!sessions.has(sid))
					return new Response("no session", { status: 404 });
				if (msg.id === undefined) return new Response(null, { status: 202 });
				if (msg.method === "tools/list") {
					// Two pages, to exercise pagination.
					const second = msg.params?.cursor === "page2";
					return Response.json({
						jsonrpc: "2.0",
						id: msg.id,
						result: second
							? { tools: MOCK_TOOLS.slice(2) }
							: { tools: MOCK_TOOLS.slice(0, 2), nextCursor: "page2" },
					});
				}
				if (msg.method === "tools/call") {
					const name = String(msg.params?.name);
					const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
					mock.calls.push({ name, args, token });
					// Answer as an event stream, to exercise SSE parsing.
					const payload = JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							content: [
								{ type: "text", text: `ran ${name} ${JSON.stringify(args)}` },
							],
							isError: false,
						},
					});
					return new Response(`event: message\ndata: ${payload}\n\n`, {
						headers: { "Content-Type": "text/event-stream" },
					});
				}
				return Response.json({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32601, message: "Method not found" },
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	mock.url = `http://127.0.0.1:${server.port}`;
	mock.mcpUrl = `${mock.url}/mcp`;
	mock.stop = () => server.stop(true);
	return mock;
}
