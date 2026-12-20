import type { CodexTargetConfig } from "../config.ts";
import { APPS_SERVER } from "./claude.ts";
import {
	agentPrompt,
	errorExcerpt,
	type HandoffInput,
	type HandoffOutput,
	type Launch,
	type RunResult,
	type RunSpec,
	runProcess,
	type TargetRunner,
	userWorkdir,
	validSessionRef,
} from "./runner.ts";

/**
 * argv for `codex exec` (new thread) or `codex exec resume <thread>`. The prompt comes from
 * stdin ("-"). Approvals are off because nobody can answer them; the sandbox decides what
 * commands may do, and danger-full-access is not accepted by the config schema.
 * `resume` has no -s/-C flags, so the sandbox goes in as a config override and the working
 * directory is the process cwd.
 */
export function buildCodexArgs(
	t: CodexTargetConfig,
	threadId: string | null,
	apps?: { url: string } | null,
	/** The user's own copy of the target's working directory. */
	workdir: string = t.workdir,
): string[] {
	const common = [
		"--json",
		"--skip-git-repo-check",
		"-c",
		`sandbox_mode="${t.sandbox}"`,
		"-c",
		'approval_policy="never"',
	];
	if (apps) {
		// The connected apps' proxy; its token comes from the environment, and the proxy itself
		// queues the calls that need the user's approval, so Codex does not ask again.
		common.push(
			"-c",
			`mcp_servers.${APPS_SERVER}.url=${JSON.stringify(apps.url)}`,
			"-c",
			`mcp_servers.${APPS_SERVER}.bearer_token_env_var="${APPS_TOKEN_ENV}"`,
			"-c",
			`mcp_servers.${APPS_SERVER}.default_tools_approval_mode="approve"`,
		);
	}
	if (t.model) common.push("-m", t.model);
	return threadId
		? ["exec", "resume", ...common, threadId, "-"]
		: ["exec", ...common, "-s", t.sandbox, "-C", workdir, "-"];
}

/** The environment variable Codex reads the run's proxy token from (set by the launcher). */
export const APPS_TOKEN_ENV = "SPRINGBUD_MCP_TOKEN";

export type CodexResult = {
	text: string;
	threadId: string | null;
	error: string | null;
};

/** Parses the `--json` JSONL event stream: thread id, last agent message, failures. */
export function parseCodexOutput(stdout: string): CodexResult {
	let threadId: string | null = null;
	let text = "";
	let error: string | null = null;
	for (const line of stdout.split("\n")) {
		if (!line.trim().startsWith("{")) continue;
		let ev: {
			type?: string;
			thread_id?: string;
			item?: { type?: string; text?: string };
			error?: { message?: string };
			message?: string;
		};
		try {
			ev = JSON.parse(line);
		} catch {
			continue;
		}
		if (ev.type === "thread.started" && ev.thread_id) threadId = ev.thread_id;
		else if (ev.type === "item.completed" && ev.item?.type === "agent_message")
			text = ev.item.text ?? text;
		else if (ev.type === "turn.failed")
			error = ev.error?.message ?? "turn failed";
		else if (ev.type === "error")
			error = ev.message ?? ev.error?.message ?? "error";
	}
	return { text, threadId, error };
}

export class CodexRunner implements TargetRunner {
	constructor(
		private readonly target: CodexTargetConfig,
		private readonly opts: {
			launch: Launch;
			timeoutMs: number;
			run?: (spec: RunSpec) => Promise<RunResult>;
		},
	) {}

	spec(input: HandoffInput, threadId: string | null): RunSpec {
		const account = input.user.account;
		const workdir = userWorkdir(this.target.workdir, account, this.opts.launch);
		return {
			cli: "codex",
			args: buildCodexArgs(this.target, threadId, input.apps, workdir),
			workdir,
			stdin: agentPrompt(input),
			// The launcher puts it in Codex's environment as APPS_TOKEN_ENV.
			appsToken: input.apps?.token ?? null,
			timeoutMs:
				(this.target.timeoutSeconds ?? 0) * 1000 || this.opts.timeoutMs,
			account,
			launch: this.opts.launch,
		};
	}

	async run(input: HandoffInput): Promise<HandoffOutput> {
		const exec = this.opts.run ?? runProcess;
		let threadId = validSessionRef(input.conversation.sessionRef);
		let res = await exec(this.spec(input, threadId));
		let parsed = parseCodexOutput(res.stdout);
		// A thread that no longer exists: start a new one instead of failing the note.
		if (threadId && res.code !== 0 && !parsed.text) {
			threadId = null;
			res = await exec(this.spec(input, null));
			parsed = parseCodexOutput(res.stdout);
		}
		if (res.timedOut) throw new Error("the agent run timed out");
		if (res.code !== 0 || parsed.error || !parsed.text) {
			throw new Error(
				`codex failed (exit ${res.code}): ${errorExcerpt(parsed.error ?? res.stderr) || "no answer"}`,
			);
		}
		return {
			output: parsed.text.trim(),
			sessionRef: validSessionRef(parsed.threadId) ?? threadId,
		};
	}
}
