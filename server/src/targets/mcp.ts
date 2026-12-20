// MCP servers for Claude Code targets. A target's `mcpConfig` file is the installation default,
// shared by every user of the target, so it holds no personal credentials. Each user can add
// their own remote servers on top of it (an override per user and target, sealed with
// SECRETS_KEY since headers often carry tokens). A run gets the merged config on the launcher's
// stdin, and the launcher writes it into that user's own home: never into argv, never into a
// shared file.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { SecretBox } from "../apps/crypto.ts";
import type { ClaudeTargetConfig } from "../config.ts";
import { APPS_SERVER } from "./claude.ts";

export const MAX_OVERRIDE_BYTES = 16 * 1024;
export const MAX_SERVERS = 20;
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,128}$/;
const MAX_HEADERS = 20;
const MAX_HEADER_VALUE = 4096;
const MAX_URL = 2048;

export type RemoteServer = {
	type: "http" | "sse";
	url: string;
	headers?: Record<string, string>;
};
/** A user's own servers, in the CLI's config shape. */
export type McpOverride = { mcpServers: Record<string, RemoteServer> };

export class McpConfigError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Checks a user's override: only remote servers (http or sse, https URLs, optional string
 * headers), no commands, at most MAX_SERVERS, and not the connected apps' server name.
 * Returns a normalized copy without unknown fields.
 */
export function parseMcpOverride(input: unknown): McpOverride {
	if (Buffer.byteLength(JSON.stringify(input ?? null)) > MAX_OVERRIDE_BYTES)
		throw new McpConfigError(
			`The MCP config is larger than ${MAX_OVERRIDE_BYTES / 1024} KB.`,
		);
	if (!isObject(input) || !isObject(input.mcpServers))
		throw new McpConfigError('Expected {"mcpServers": {…}}.');
	const entries = Object.entries(input.mcpServers);
	if (entries.length > MAX_SERVERS)
		throw new McpConfigError(`At most ${MAX_SERVERS} servers.`);
	const out: Record<string, RemoteServer> = {};
	for (const [name, raw] of entries) {
		if (!SERVER_NAME.test(name))
			throw new McpConfigError(
				`Server name "${name.slice(0, 64)}": letters, digits, _ and - only.`,
			);
		if (name.toLowerCase() === APPS_SERVER)
			throw new McpConfigError(
				`"${APPS_SERVER}" is reserved for the connected apps.`,
			);
		if (!isObject(raw))
			throw new McpConfigError(`Server "${name}": expected an object.`);
		if (raw.type !== "http" && raw.type !== "sse")
			throw new McpConfigError(
				`Server "${name}": only remote servers (type "http" or "sse") can be added.`,
			);
		for (const key of Object.keys(raw))
			if (!["type", "url", "headers"].includes(key))
				throw new McpConfigError(
					`Server "${name}": unknown field "${key.slice(0, 64)}" (only type, url and headers).`,
				);
		if (typeof raw.url !== "string" || raw.url.length > MAX_URL)
			throw new McpConfigError(`Server "${name}": url is required.`);
		let url: URL;
		try {
			url = new URL(raw.url);
		} catch {
			throw new McpConfigError(`Server "${name}": url is not a URL.`);
		}
		if (url.protocol !== "https:")
			throw new McpConfigError(`Server "${name}": the url must be https.`);
		const server: RemoteServer = { type: raw.type, url: raw.url };
		if (raw.headers !== undefined) {
			if (!isObject(raw.headers))
				throw new McpConfigError(
					`Server "${name}": headers must map names to strings.`,
				);
			const headers = Object.entries(raw.headers);
			if (headers.length > MAX_HEADERS)
				throw new McpConfigError(
					`Server "${name}": at most ${MAX_HEADERS} headers.`,
				);
			server.headers = {};
			for (const [h, v] of headers) {
				if (
					!HEADER_NAME.test(h) ||
					typeof v !== "string" ||
					v.length > MAX_HEADER_VALUE ||
					/[\r\n\0]/.test(v)
				)
					throw new McpConfigError(
						`Server "${name}": headers must map names to single-line strings.`,
					);
				server.headers[h] = v;
			}
		}
		out[name] = server;
	}
	return { mcpServers: out };
}

const context = (userId: number, targetId: string) =>
	`mcp_overrides:${userId}:${targetId}`;

const NO_KEY =
	"Your own MCP servers need SECRETS_KEY in the server's environment.";

/** The user's override for a target, or null. Only that user's row is read. */
export function getMcpOverride(
	db: Database,
	box: SecretBox | null,
	userId: number,
	targetId: string,
): McpOverride | null {
	const row = db
		.query(
			"SELECT config_enc FROM mcp_overrides WHERE user_id = ? AND target_id = ?",
		)
		.get(userId, targetId) as { config_enc: string } | null;
	if (!row) return null;
	if (!box) throw new McpConfigError(NO_KEY, 409);
	return box.openJson<McpOverride>(row.config_enc, context(userId, targetId));
}

export function setMcpOverride(
	db: Database,
	box: SecretBox | null,
	userId: number,
	targetId: string,
	config: McpOverride,
	now = Date.now(),
): void {
	if (!box) throw new McpConfigError(NO_KEY, 409);
	db.query(
		`INSERT INTO mcp_overrides (user_id, target_id, config_enc, updated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT (user_id, target_id) DO UPDATE SET config_enc = excluded.config_enc,
			updated_at = excluded.updated_at`,
	).run(userId, targetId, box.sealJson(config, context(userId, targetId)), now);
}

export function clearMcpOverride(
	db: Database,
	userId: number,
	targetId: string,
): boolean {
	return (
		db
			.query("DELETE FROM mcp_overrides WHERE user_id = ? AND target_id = ?")
			.run(userId, targetId).changes > 0
	);
}

/** The installation default (the target's mcpConfig file), or an empty config. */
export function readDefaultMcp(t: ClaudeTargetConfig): {
	mcpServers: Record<string, unknown>;
} {
	if (!t.mcpConfig) return { mcpServers: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(t.mcpConfig, "utf8"));
	} catch {
		throw new Error(
			`the MCP config of target ${t.id} could not be read as JSON`,
		);
	}
	if (!isObject(parsed) || !isObject(parsed.mcpServers))
		throw new Error(`the MCP config of target ${t.id} has no mcpServers`);
	return { ...parsed, mcpServers: parsed.mcpServers };
}

/** Default and override merged: the user's servers replace defaults of the same name. */
export function mergeMcp(
	base: { mcpServers: Record<string, unknown> },
	override: McpOverride,
): { mcpServers: Record<string, unknown> } {
	return {
		...base,
		mcpServers: { ...base.mcpServers, ...override.mcpServers },
	};
}

/**
 * The MCP config (JSON) a user's run of this target gets, or null when the user has no
 * override (the run then uses the target's mcpConfig file, as before).
 */
export function effectiveMcpConfig(
	db: Database,
	box: SecretBox | null,
	userId: number,
	t: ClaudeTargetConfig,
): string | null {
	const override = getMcpOverride(db, box, userId, t.id);
	if (!override) return null;
	return JSON.stringify(mergeMcp(readDefaultMcp(t), override));
}
