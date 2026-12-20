import type { Env, TargetConfig } from "../config.ts";
import { ClaudeCodeRunner } from "./claude.ts";
import { CodexRunner } from "./codex.ts";
import type { TargetRunner } from "./runner.ts";
import { WebhookRunner } from "./webhook.ts";

export type Binaries = { claude: string; codex: string };

export function createRunner(
	t: TargetConfig,
	env: Env,
	bins: Binaries = { claude: "claude", codex: "codex" },
	source: Record<string, string | undefined> = process.env,
): TargetRunner {
	const timeoutMs = env.AGENT_TIMEOUT_SECONDS * 1000;
	const common = {
		agentHome: env.AGENT_HOME,
		runAs: env.AGENT_USER || undefined,
		timeZone: env.TIMEZONE,
		timeoutMs,
	};
	switch (t.kind) {
		case "claude_code":
			return new ClaudeCodeRunner(t, { ...common, bin: bins.claude });
		case "codex":
			return new CodexRunner(t, { ...common, bin: bins.codex });
		case "webhook":
			return new WebhookRunner(t, { secret: source[t.secretEnv], timeoutMs });
	}
}

/** What the API shows about a target: no URLs, paths or tool lists. */
export function targetView(t: TargetConfig, mode: string) {
	return {
		id: t.id,
		kind: t.kind,
		description: t.description,
		mode,
		approval: t.approval,
	};
}
