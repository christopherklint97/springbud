import type { Env, TargetConfig } from "../config.ts";
import { ClaudeCodeRunner } from "./claude.ts";
import { CodexRunner } from "./codex.ts";
import { type Launch, launchFromEnv, type TargetRunner } from "./runner.ts";
import { WebhookRunner } from "./webhook.ts";

export function createRunner(
	t: TargetConfig,
	env: Env,
	source: Record<string, string | undefined> = process.env,
	launch: Launch = launchFromEnv(env),
): TargetRunner {
	const timeoutMs = env.AGENT_TIMEOUT_SECONDS * 1000;
	switch (t.kind) {
		case "claude_code":
			return new ClaudeCodeRunner(t, { launch, timeoutMs });
		case "codex":
			return new CodexRunner(t, { launch, timeoutMs });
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
