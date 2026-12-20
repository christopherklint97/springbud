import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const CONVERSATION_MODES = ["new", "single", "recent", "daily"] as const;
export type ConversationMode = (typeof CONVERSATION_MODES)[number];

const id = z
	.string()
	.regex(
		/^[a-z][a-z0-9_]{0,31}$/,
		"lowercase letters, digits and _; starts with a letter",
	);

const base = {
	id,
	description: z.string().min(1).max(500),
	mode: z.enum(CONVERSATION_MODES).default("recent"),
	/** risky: ask before risky intents (default); always: ask before every hand-off; never: never ask. */
	approval: z.enum(["risky", "always", "never"]).default("risky"),
	timeoutSeconds: z.number().int().min(5).max(1800).optional(),
};

// Tools that run shell commands, write files or pull untrusted content from the web. They stay
// denied unless the target opts in explicitly.
export const CLAUDE_DANGEROUS_TOOLS = [
	"Bash",
	"Edit",
	"Write",
	"NotebookEdit",
	"WebFetch",
	"WebSearch",
] as const;

const claudeTarget = z.object({
	...base,
	kind: z.literal("claude_code"),
	/** Working directory of the CLI; also the only place it may write when allowWrites is on. */
	workdir: z.string().startsWith("/"),
	/** Permission rules that run without asking, e.g. "mcp__grocery__add_item". */
	allowedTools: z.array(z.string().min(1)).default([]),
	disallowedTools: z.array(z.string().min(1)).default([]),
	/** MCP config file (JSON) passed with --strict-mcp-config; omit to use the CLI's own config. */
	mcpConfig: z.string().startsWith("/").optional(),
	/** dontAsk: anything not allow-listed is denied. plan: read-only planning. */
	permissionMode: z.enum(["dontAsk", "plan"]).default("dontAsk"),
	allowBash: z.boolean().default(false),
	/** Lets Edit/Write work inside `workdir` only. */
	allowWrites: z.boolean().default(false),
	allowWeb: z.boolean().default(false),
	maxTurns: z.number().int().min(1).max(100).default(10),
	model: z.string().optional(),
	appendSystemPrompt: z.string().max(4000).optional(),
});

const codexTarget = z.object({
	...base,
	kind: z.literal("codex"),
	workdir: z.string().startsWith("/"),
	/** danger-full-access is not accepted. */
	sandbox: z.enum(["read-only", "workspace-write"]).default("read-only"),
	model: z.string().optional(),
});

const webhookTarget = z.object({
	...base,
	kind: z.literal("webhook"),
	url: z.url({ protocol: /^https?$/ }),
	/** Name of the environment variable holding the HMAC secret (never the secret itself). */
	secretEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
});

export const targetSchema = z.discriminatedUnion("kind", [
	claudeTarget,
	codexTarget,
	webhookTarget,
]);
export type TargetConfig = z.infer<typeof targetSchema>;
export type ClaudeTargetConfig = z.infer<typeof claudeTarget>;
export type CodexTargetConfig = z.infer<typeof codexTarget>;
export type WebhookTargetConfig = z.infer<typeof webhookTarget>;

export const targetsFileSchema = z
	.object({ targets: z.array(targetSchema).default([]) })
	.superRefine((v, ctx) => {
		const seen = new Set<string>();
		for (const t of v.targets) {
			if (seen.has(t.id))
				ctx.addIssue({
					code: "custom",
					message: `duplicate target id ${t.id}`,
				});
			seen.add(t.id);
		}
	});

/** Parses a targets file (YAML or JSON). Throws with a readable message when invalid. */
export function parseTargets(text: string, path = "targets"): TargetConfig[] {
	const raw = path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
	const parsed = targetsFileSchema.safeParse(raw ?? {});
	if (!parsed.success) {
		throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
	}
	return parsed.data.targets;
}

export function loadTargets(path: string): TargetConfig[] {
	if (!existsSync(path)) return [];
	return parseTargets(readFileSync(path, "utf8"), path);
}

const bool = (d: boolean) =>
	z
		.enum(["1", "0", "true", "false", "yes", "no", ""])
		.optional()
		.transform((v) =>
			v === undefined || v === "" ? d : ["1", "true", "yes"].includes(v),
		);

/** A fixed return URL for native sign-ins: an app scheme or https, nothing that runs or embeds. */
function validReturnUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.search || url.hash || url.username || url.password) return false;
	if (url.protocol === "https:") return true;
	return (
		/^[a-z][a-z0-9+.-]*:$/.test(url.protocol) &&
		![
			"http:",
			"javascript:",
			"data:",
			"file:",
			"blob:",
			"vbscript:",
			"about:",
		].includes(url.protocol)
	);
}

const envSchema = z.object({
	HOST: z.string().default("127.0.0.1"),
	PORT: z.coerce.number().int().default(3310),
	PUBLIC_URL: z.string().default(""),
	DATA_DIR: z.string().default("./data"),
	TARGETS_FILE: z.string().default("/config/targets.yaml"),
	/** Parent of the users' agent homes (<AGENT_HOME>/u<id>). */
	AGENT_HOME: z.string().default("/agent-home"),
	/** Parent of the users' workspaces: a target's /workspace/x runs in /workspace/u<id>/x. */
	WORKSPACE_DIR: z.string().default("/workspace"),
	/**
	 * accounts: each user's agent CLIs run as their own Unix account (sb-u<id>) through sudo and
	 * the root-owned launcher (the image). none: as the server's own user, with a per-user HOME
	 * (development only: no isolation between users).
	 */
	AGENT_ISOLATION: z.enum(["accounts", "none"]).default("none"),
	/** The launcher that starts a CLI for one user (docker/springbud-agent). */
	AGENT_LAUNCHER: z.string().default("/usr/local/libexec/springbud-agent"),
	/** The root-only account helper, run through sudo (docker/springbud-account). */
	AGENT_ACCOUNT_HELPER: z.string().default("/usr/local/sbin/springbud-account"),
	/**
	 * restricted: the agent accounts may reach only the internet and the apps proxy, not the host,
	 * its loopback services or the local network (docker/springbud-egress, applied at start; the
	 * container needs its own network and NET_ADMIN). open: no limit. Only with accounts isolation.
	 */
	AGENT_EGRESS: z.enum(["restricted", "open"]).default("restricted"),
	/** The root-only egress helper, run through sudo (docker/springbud-egress). */
	AGENT_EGRESS_HELPER: z.string().default("/usr/local/sbin/springbud-egress"),
	/**
	 * Peers whose CF-Connecting-IP header is trusted (comma-separated addresses), i.e. the local
	 * tunnel or reverse proxy. "gateway" is the container's default gateway: the address a
	 * published port's connections come from on a Docker bridge network.
	 */
	TRUSTED_PROXIES: z.string().default("127.0.0.1,::1"),
	/** Where the unmodified CLI binaries are (only read in AGENT_ISOLATION=none). */
	AGENT_CLI_DIR: z.string().default("/opt/agent-cli"),
	/** Agent CLI runs at the same time across all users (each user: one at a time). */
	MAX_CONCURRENT_RUNS: z.coerce.number().int().min(1).max(8).default(2),
	/** Per-user daily caps; admins can override them per user. 0 = no cap. */
	DAILY_NOTE_LIMIT: z.coerce.number().int().min(0).default(100),
	/**
	 * OpenRouter spend per user and day, in USD: transcription, routing and summaries, as reported
	 * by OpenRouter (the fallback transcription is estimated when it reports no cost).
	 */
	DAILY_SPEND_LIMIT_USD: z.coerce.number().min(0).default(1),
	TIMEZONE: z.string().default("Europe/Stockholm"),

	OPENROUTER_API_KEY: z.string().default(""),
	OPENROUTER_BASE_URL: z.string().default("https://openrouter.ai/api/v1"),
	/** deny: only providers that do not store or train on prompts. */
	OPENROUTER_DATA_COLLECTION: z.enum(["deny", "allow"]).default("deny"),
	ROUTER_MODEL: z.string().default("anthropic/claude-haiku-5.5"),
	SUMMARY_MODEL: z.string().default(""),
	STT_MODEL: z.string().default("google/gemini-3.1-flash-lite"),
	STT_FALLBACK_MODEL: z.string().default("openai/gpt-transcribe"),
	/**
	 * Price of the fallback speech-to-text model per minute of audio, in USD: counts toward the
	 * daily spend when OpenRouter reports no cost for a transcription.
	 */
	STT_FALLBACK_USD_PER_MINUTE: z.coerce.number().min(0).default(0.006),

	MAX_AUDIO_BYTES: z.coerce
		.number()
		.int()
		.default(2 * 1024 * 1024),
	MAX_AUDIO_SECONDS: z.coerce.number().int().default(120),
	/** 0 = delete audio as soon as a note is done. */
	AUDIO_RETENTION_DAYS: z.coerce.number().min(0).default(0),
	/** Audio of failed or rejected notes is kept this long for a retry. */
	FAILED_AUDIO_RETENTION_DAYS: z.coerce.number().min(0).default(7),
	RECENT_WINDOW_MINUTES: z.coerce.number().min(1).default(15),
	AGENT_TIMEOUT_SECONDS: z.coerce.number().int().min(5).default(300),

	NTFY_URL: z.string().default(""),
	NTFY_TOKEN: z.string().default(""),
	NTFY_INCLUDE_RESULT: bool(true),

	PAIRING_CODE_TTL_MINUTES: z.coerce.number().int().min(1).max(60).default(10),

	/**
	 * Invite-only sign-in by email: codes are sent with Resend (RESEND_API_KEY) from EMAIL_FROM,
	 * e.g. "Springbud <springbud@example.com>". Without them email sign-in is off (pairing codes
	 * still work). EMAIL_OUTBOX writes the mails to a file instead (development); NODE_ENV=test
	 * always does, and never calls Resend.
	 */
	RESEND_API_KEY: z.string().default(""),
	EMAIL_FROM: z.string().default(""),
	EMAIL_OUTBOX: z.string().default(""),

	/** Key for app tokens at rest: 64 hex characters (or base64 of 32 bytes). Empty disables apps. */
	SECRETS_KEY: z.string().default(""),
	/** Loopback port of the MCP endpoint the agent CLIs use for connected apps. */
	APPS_PROXY_PORT: z.coerce.number().int().min(1).max(65535).default(3311),
	/** Allow http:// app URLs (local development and tests only). */
	APPS_ALLOW_HTTP: bool(false),
	/**
	 * Where an app sign-in started by the native app returns to when it is done (with
	 * `?flow=<id>&status=connected|failed`). Only this value is ever used, never one from a request.
	 */
	APP_RETURN_URL: z
		.string()
		.default("springbud://oauth-complete")
		.refine(validReturnUrl, {
			message:
				"a URL such as springbud://oauth-complete or https://…, without query, fragment or credentials",
		}),
});

export type Env = z.infer<typeof envSchema> & {
	/** TRUSTED_PROXIES resolved to addresses (IPv4-mapped IPv6 written as IPv4). */
	trustedProxies: Set<string>;
	dbPath: string;
	audioDir: string;
	summaryModel: string;
};

/** An address as the server compares it: IPv4-mapped IPv6 (::ffff:a.b.c.d) as plain IPv4. */
export function normalizeIp(ip: string): string {
	const v = ip.trim().toLowerCase();
	return v.startsWith("::ffff:") && v.includes(".") ? v.slice(7) : v;
}

/** The default IPv4 gateway from a /proc/net/route table, or null. */
export function defaultGateway(routeTable: string): string | null {
	for (const line of routeTable.split("\n").slice(1)) {
		const [, dest, gw, flags] = line.trim().split(/\s+/);
		// RTF_UP | RTF_GATEWAY
		if (
			dest !== "00000000" ||
			!gw ||
			(Number.parseInt(flags ?? "0", 16) & 3) !== 3
		)
			continue;
		const n = Number.parseInt(gw, 16);
		if (!Number.isFinite(n) || n === 0) continue;
		// Little-endian, as the kernel prints it.
		return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].join(".");
	}
	return null;
}

export function parseTrustedProxies(
	value: string,
	readRoutes: () => string = () => readFileSync("/proc/net/route", "utf8"),
): Set<string> {
	const out = new Set<string>();
	for (const raw of value.split(",")) {
		const v = raw.trim();
		if (!v) continue;
		if (v === "gateway") {
			let gw: string | null = null;
			try {
				gw = defaultGateway(readRoutes());
			} catch {}
			if (!gw)
				throw new Error(
					'TRUSTED_PROXIES: no default gateway found for "gateway"',
				);
			out.add(gw);
			continue;
		}
		if (!/^[0-9a-fA-F:.]+$/.test(v))
			throw new Error(`TRUSTED_PROXIES: not an IP address: ${v}`);
		out.add(normalizeIp(v));
	}
	return out;
}

export function loadEnv(
	source: Record<string, string | undefined> = process.env,
): Env {
	const parsed = envSchema.safeParse(source);
	if (!parsed.success)
		throw new Error(`invalid environment: ${z.prettifyError(parsed.error)}`);
	const e = parsed.data;
	return {
		...e,
		PUBLIC_URL:
			e.PUBLIC_URL.replace(/\/+$/, "") || `http://${e.HOST}:${e.PORT}`,
		trustedProxies: parseTrustedProxies(e.TRUSTED_PROXIES),
		dbPath: join(e.DATA_DIR, "springbud.db"),
		audioDir: join(e.DATA_DIR, "audio"),
		summaryModel: e.SUMMARY_MODEL || e.ROUTER_MODEL,
	};
}
