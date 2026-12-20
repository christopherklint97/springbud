// A small MCP client over the Streamable HTTP transport: initialize, tools/list, tools/call.
// Responses may be plain JSON or a server-sent event stream. Nothing here logs.
import type { FetchLike } from "./oauth.ts";

export const PROTOCOL_VERSION = "2025-06-18";

export type ToolAnnotations = {
	title?: string;
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
};

export type ToolInfo = {
	name: string;
	title?: string;
	description?: string;
	inputSchema: Record<string, unknown>;
	annotations?: ToolAnnotations;
};

export type ContentBlock = {
	type: string;
	text?: string;
	[k: string]: unknown;
};

export type ToolResult = {
	content: ContentBlock[];
	isError: boolean;
	structuredContent?: unknown;
};

export class McpHttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export class McpRpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

type Session = { id: string | null; version: string };

const MAX_TOOLS = 500;
const MAX_RESPONSE = 4 * 1024 * 1024;

async function readCapped(res: Response): Promise<string> {
	const reader = res.body?.getReader();
	if (!reader) return "";
	const dec = new TextDecoder();
	let out = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out += dec.decode(value, { stream: true });
		if (out.length > MAX_RESPONSE) {
			await reader.cancel().catch(() => {});
			throw new Error("the MCP response is too large");
		}
	}
	return out;
}

/** Picks the JSON-RPC response with `id` out of a JSON body or an SSE stream. */
export function parseRpcBody(
	text: string,
	contentType: string,
	id: number,
): { result?: unknown; error?: { code: number; message: string } } | null {
	const messages: unknown[] = [];
	if (contentType.includes("text/event-stream")) {
		for (const block of text.split(/\r?\n\r?\n/)) {
			const data = block
				.split(/\r?\n/)
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trimStart())
				.join("\n");
			if (!data) continue;
			try {
				messages.push(JSON.parse(data));
			} catch {}
		}
	} else if (text.trim()) {
		const parsed = JSON.parse(text) as unknown;
		if (Array.isArray(parsed)) messages.push(...parsed);
		else messages.push(parsed);
	}
	for (const m of messages) {
		const msg = m as { id?: unknown; result?: unknown; error?: unknown };
		if (msg && msg.id === id && ("result" in msg || "error" in msg))
			return msg as {
				result?: unknown;
				error?: { code: number; message: string };
			};
	}
	return null;
}

export class McpClient {
	private session: Session | null = null;
	private nextId = 1;

	constructor(
		private readonly url: string,
		private readonly opts: {
			/** The current bearer token (or null for servers without auth). */
			token: () => Promise<string | null>;
			fetch?: FetchLike;
			timeoutMs?: number;
		},
	) {}

	private async post(
		body: Record<string, unknown>,
		expectResponse: boolean,
	): Promise<{
		result?: unknown;
		error?: { code: number; message: string };
	} | null> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		};
		const token = await this.opts.token();
		if (token) headers.Authorization = `Bearer ${token}`;
		if (this.session?.id) headers["Mcp-Session-Id"] = this.session.id;
		if (this.session) headers["MCP-Protocol-Version"] = this.session.version;
		const res = await (this.opts.fetch ?? fetch)(this.url, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			// A token must never follow a redirect to another host.
			redirect: "manual",
			signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
		});
		if (res.status === 404 && this.session?.id) {
			this.session = null;
			await res.body?.cancel().catch(() => {});
			throw new McpHttpError(404, "session expired");
		}
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			throw new McpHttpError(res.status, `the app answered HTTP ${res.status}`);
		}
		if (body.method === "initialize") {
			this.session = {
				id: res.headers.get("mcp-session-id"),
				version: PROTOCOL_VERSION,
			};
		}
		if (!expectResponse) {
			await res.body?.cancel().catch(() => {});
			return null;
		}
		const text = await readCapped(res);
		const parsed = parseRpcBody(
			text,
			res.headers.get("content-type") ?? "",
			body.id as number,
		);
		if (!parsed) throw new Error("the app sent no answer");
		return parsed;
	}

	private async request(
		method: string,
		params: Record<string, unknown>,
	): Promise<unknown> {
		const id = this.nextId++;
		const res = await this.post({ jsonrpc: "2.0", id, method, params }, true);
		if (res?.error)
			throw new McpRpcError(
				res.error.code,
				String(res.error.message ?? "error").slice(0, 200),
			);
		return res?.result;
	}

	async initialize(): Promise<void> {
		this.session = null;
		const result = (await this.request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "springbud", version: "1" },
		})) as { protocolVersion?: string } | undefined;
		if (this.session && result?.protocolVersion)
			(this.session as Session).version = result.protocolVersion;
		await this.post(
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			false,
		);
	}

	/** Runs `fn` on an initialized session; re-initializes once if the session expired. */
	private async withSession<T>(fn: () => Promise<T>): Promise<T> {
		if (!this.session) await this.initialize();
		try {
			return await fn();
		} catch (err) {
			if (err instanceof McpHttpError && err.status === 404) {
				await this.initialize();
				return fn();
			}
			throw err;
		}
	}

	async listTools(): Promise<ToolInfo[]> {
		return this.withSession(async () => {
			const tools: ToolInfo[] = [];
			let cursor: string | undefined;
			do {
				const res = (await this.request(
					"tools/list",
					cursor ? { cursor } : {},
				)) as { tools?: ToolInfo[]; nextCursor?: string } | undefined;
				for (const t of res?.tools ?? []) {
					if (typeof t?.name !== "string") continue;
					tools.push({
						name: t.name.slice(0, 128),
						...(t.title ? { title: String(t.title).slice(0, 200) } : {}),
						...(t.description
							? { description: String(t.description).slice(0, 2000) }
							: {}),
						inputSchema:
							t.inputSchema && typeof t.inputSchema === "object"
								? t.inputSchema
								: { type: "object" },
						...(t.annotations ? { annotations: t.annotations } : {}),
					});
				}
				cursor = res?.nextCursor;
			} while (cursor && tools.length < MAX_TOOLS);
			return tools;
		});
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
	): Promise<ToolResult> {
		return this.withSession(async () => {
			const res = (await this.request("tools/call", {
				name,
				arguments: args,
			})) as Partial<ToolResult> | undefined;
			return {
				content: Array.isArray(res?.content) ? res.content : [],
				isError: res?.isError === true,
				...(res?.structuredContent !== undefined
					? { structuredContent: res.structuredContent }
					: {}),
			};
		});
	}

	reset(): void {
		this.session = null;
	}
}

/** The text of a tool result, for the router and the note. */
export function resultText(r: ToolResult, max = 4000): string {
	const parts = r.content.map((c) =>
		c.type === "text" && typeof c.text === "string" ? c.text : `[${c.type}]`,
	);
	if (!parts.length && r.structuredContent !== undefined)
		parts.push(JSON.stringify(r.structuredContent));
	const text = parts.join("\n").trim();
	return text.length > max ? `${text.slice(0, max)}…` : text;
}
