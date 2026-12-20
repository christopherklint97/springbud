import { CLAUDE_DANGEROUS_TOOLS, type ClaudeTargetConfig } from "../config.ts";
import {
	agentPrompt,
	childEnv,
	errorExcerpt,
	type HandoffInput,
	type HandoffOutput,
	type RunResult,
	type RunSpec,
	runProcess,
	type TargetRunner,
	validSessionRef,
} from "./runner.ts";

export const DEFAULT_CLAUDE_SYSTEM_PROMPT =
	"You act on short voice notes from your user. Be brief. Use only the tools you have; never guess personal data.";

/** Tool permission lists for a target: opt-ins move a dangerous tool from deny to allow. */
export function claudeToolLists(t: ClaudeTargetConfig): {
	allowed: string[];
	denied: string[];
} {
	const optedIn = new Set<string>();
	const allowed = [...t.allowedTools];
	if (t.allowBash) {
		optedIn.add("Bash");
		allowed.push("Bash");
	}
	if (t.allowWrites) {
		// Relative rules resolve against the working directory: writes stay inside it.
		for (const tool of ["Edit", "Write", "NotebookEdit"]) optedIn.add(tool);
		allowed.push("Edit(./**)", "Write(./**)");
	}
	// Files the CLI itself loads (settings with hooks, MCP servers, memory) stay read-only, so a
	// run cannot plant instructions or commands for the next one.
	const protectedFiles = t.allowWrites
		? [
				"./.claude/**",
				"./.mcp.json",
				"./CLAUDE.md",
				"./CLAUDE.local.md",
			].flatMap((f) => [`Edit(${f})`, `Write(${f})`])
		: [];
	if (t.allowWeb) {
		for (const tool of ["WebFetch", "WebSearch"]) {
			optedIn.add(tool);
			allowed.push(tool);
		}
	}
	const denied = [
		...CLAUDE_DANGEROUS_TOOLS.filter((tool) => !optedIn.has(tool)),
		...protectedFiles,
		...t.disallowedTools,
	];
	return { allowed: [...new Set(allowed)], denied: [...new Set(denied)] };
}

/**
 * argv for `claude -p`. The prompt is not in argv (it goes in on stdin), and nothing long-lived
 * is either: the CLI authenticates with the sign-in stored in its own HOME, and the connected
 * apps' endpoint takes a token that only works for this run.
 */
export function buildClaudeArgs(
	t: ClaudeTargetConfig,
	session: { id: string; resume: boolean },
	apps?: { url: string; token: string } | null,
): string[] {
	const { allowed, denied } = claudeToolLists(t);
	// The connected apps' tools: the proxy decides which exist and queues the risky ones.
	if (apps) allowed.push(`mcp__${APPS_SERVER}`);
	const args = [
		"-p",
		"--output-format",
		"json",
		"--permission-mode",
		t.permissionMode,
		// Nobody is there to answer a prompt: anything that would ask is denied.
		"--permission-prompts",
		"none",
		// Only the user-level settings in the agent's HOME: none from the (agent-writable)
		// working directory.
		"--setting-sources",
		"user",
		"--max-turns",
		String(t.maxTurns),
	];
	if (allowed.length) args.push("--allowedTools", ...allowed);
	args.push("--disallowedTools", ...denied);
	// Resumed sessions do not keep MCP config or tool lists, so they are passed on every run.
	const mcp: string[] = [];
	if (t.mcpConfig) mcp.push(t.mcpConfig);
	if (apps) mcp.push(claudeAppsConfig(apps));
	if (t.mcpConfig) args.push("--strict-mcp-config");
	if (mcp.length) args.push("--mcp-config", ...mcp);
	if (t.model) args.push("--model", t.model);
	args.push(
		"--append-system-prompt",
		t.appendSystemPrompt ?? DEFAULT_CLAUDE_SYSTEM_PROMPT,
	);
	args.push(session.resume ? "--resume" : "--session-id", session.id);
	return args;
}

/** The MCP server name of the connected apps in the agents' config. */
export const APPS_SERVER = "springbud";

/**
 * Inline MCP config for the run's proxy endpoint. The token is valid for this run only, for the
 * tools enabled for this target, and is revoked when the run ends.
 */
export function claudeAppsConfig(apps: { url: string; token: string }): string {
	return JSON.stringify({
		mcpServers: {
			[APPS_SERVER]: {
				type: "http",
				url: apps.url,
				headers: { Authorization: `Bearer ${apps.token}` },
			},
		},
	});
}

export type ClaudeResult = {
	text: string;
	sessionId: string | null;
	isError: boolean;
};

/** Parses `--output-format json`: one result object (the last JSON line wins). */
export function parseClaudeOutput(stdout: string): ClaudeResult | null {
	const lines = stdout.trim().split("\n").reverse();
	for (const line of lines) {
		try {
			const obj = JSON.parse(line) as {
				type?: string;
				subtype?: string;
				is_error?: boolean;
				result?: string;
				session_id?: string;
			};
			if (obj.type !== "result") continue;
			return {
				text: typeof obj.result === "string" ? obj.result : "",
				sessionId: obj.session_id ?? null,
				// A rate-limit failure can still say subtype "success"; is_error is the truth.
				isError: obj.is_error === true || obj.subtype !== "success",
			};
		} catch {
			// not JSON
		}
	}
	return null;
}

const SESSION_GONE =
	/no conversation found|session .*not found|could not find session/i;

export class ClaudeCodeRunner implements TargetRunner {
	constructor(
		private readonly target: ClaudeTargetConfig,
		private readonly opts: {
			bin: string;
			agentHome: string;
			timeZone: string;
			timeoutMs: number;
			runAs?: string;
			run?: (spec: RunSpec) => Promise<RunResult>;
		},
	) {}

	spec(input: HandoffInput, session: { id: string; resume: boolean }): RunSpec {
		return {
			bin: this.opts.bin,
			args: buildClaudeArgs(this.target, session, input.apps),
			cwd: this.target.workdir,
			env: childEnv(this.opts.agentHome, this.opts.timeZone),
			stdin: agentPrompt(input),
			timeoutMs:
				(this.target.timeoutSeconds ?? 0) * 1000 || this.opts.timeoutMs,
			runAs: this.opts.runAs,
		};
	}

	async run(input: HandoffInput): Promise<HandoffOutput> {
		const exec = this.opts.run ?? runProcess;
		const existing = validSessionRef(input.conversation.sessionRef);
		let session = existing
			? { id: existing, resume: true }
			: { id: crypto.randomUUID(), resume: false };
		let res = await exec(this.spec(input, session));
		// The CLI prunes old sessions; start a new one instead of failing the note.
		if (
			session.resume &&
			res.code !== 0 &&
			SESSION_GONE.test(res.stdout + res.stderr)
		) {
			session = { id: crypto.randomUUID(), resume: false };
			res = await exec(this.spec(input, session));
		}
		if (res.timedOut) throw new Error("the agent run timed out");
		const parsed = parseClaudeOutput(res.stdout);
		if (!parsed) {
			throw new Error(
				`claude exited with ${res.code}: ${errorExcerpt(res.stderr || res.stdout) || "no output"}`,
			);
		}
		if (parsed.isError || res.code !== 0) {
			throw new Error(
				`claude reported an error: ${errorExcerpt(parsed.text) || `exit ${res.code}`}`,
			);
		}
		return {
			output: parsed.text.trim(),
			sessionRef: validSessionRef(parsed.sessionId) ?? session.id,
		};
	}
}
