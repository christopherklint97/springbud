// The local MCP endpoint the agent CLIs use for connected apps. It listens on loopback only (a
// separate port that the public tunnel does not forward), accepts only a run's short-lived token,
// lists only the tools enabled for that run's target, and queues calls that need approval. The
// CLIs never see an app's own token.
import type { AppGateway } from "./gateway.ts";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

function rpc(id: unknown, result: unknown): Response {
	return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcError(
	id: unknown,
	code: number,
	message: string,
	status = 200,
): Response {
	return Response.json(
		{ jsonrpc: "2.0", id: id ?? null, error: { code, message } },
		{ status },
	);
}

export function createProxy(gateway: AppGateway) {
	return {
		async fetch(req: Request): Promise<Response> {
			const url = new URL(req.url);
			if (url.pathname !== "/mcp")
				return new Response("Not found", { status: 404 });
			// Requests relayed by the public tunnel carry this header: never serve them.
			if (
				req.headers.get("cf-connecting-ip") ||
				req.headers.get("x-forwarded-for")
			)
				return new Response("Forbidden", { status: 403 });
			const auth = req.headers.get("authorization") ?? "";
			const run = auth.startsWith("Bearer ")
				? gateway.runFor(auth.slice(7).trim())
				: null;
			if (!run)
				return new Response(JSON.stringify({ error: "invalid_token" }), {
					status: 401,
					headers: {
						"Content-Type": "application/json",
						"WWW-Authenticate": 'Bearer error="invalid_token"',
					},
				});
			if (req.method === "DELETE") return new Response(null, { status: 204 });
			if (req.method !== "POST")
				return new Response("Method not allowed", {
					status: 405,
					headers: { Allow: "POST" },
				});
			let msg: {
				id?: unknown;
				method?: unknown;
				params?: Record<string, unknown>;
			};
			try {
				msg = (await req.json()) as typeof msg;
			} catch {
				return rpcError(null, -32700, "Parse error", 400);
			}
			if (!msg || typeof msg.method !== "string")
				return rpcError(msg?.id, -32600, "Invalid request", 400);
			// Notifications (no id) are acknowledged without a body.
			if (msg.id === undefined) return new Response(null, { status: 202 });
			switch (msg.method) {
				case "initialize": {
					const asked = String(msg.params?.protocolVersion ?? "");
					return rpc(msg.id, {
						protocolVersion: SUPPORTED_VERSIONS.includes(asked)
							? asked
							: SUPPORTED_VERSIONS[1],
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: "springbud", version: "1" },
						instructions:
							"Tools of the user's connected apps. Calls that change data may be queued for the user's approval.",
					});
				}
				case "ping":
					return rpc(msg.id, {});
				case "tools/list":
					return rpc(msg.id, {
						tools: gateway.runTools(run).map((t) => ({
							name: t.name,
							...(t.tool.title ? { title: t.tool.title } : {}),
							description: t.tool.description ?? t.tool.title ?? t.tool.name,
							inputSchema: t.tool.inputSchema,
							...(t.tool.annotations
								? { annotations: t.tool.annotations }
								: {}),
						})),
					});
				case "tools/call": {
					const name = msg.params?.name;
					const args = msg.params?.arguments ?? {};
					if (
						typeof name !== "string" ||
						typeof args !== "object" ||
						Array.isArray(args)
					)
						return rpcError(msg.id, -32602, "Invalid params");
					return rpc(
						msg.id,
						await gateway.runCall(run, name, args as Record<string, unknown>),
					);
				}
				default:
					return rpcError(msg.id, -32601, "Method not found");
			}
		},
	};
}
