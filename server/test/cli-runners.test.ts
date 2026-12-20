import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildClaudeArgs, ClaudeCodeRunner } from "../src/targets/claude.ts";
import { buildCodexArgs, CodexRunner } from "../src/targets/codex.ts";
import type { HandoffInput } from "../src/targets/runner.ts";
import { commandFor, runProcess } from "../src/targets/runner.ts";
import { target, tempDir } from "./helpers.ts";

// Fake `claude` and `codex` binaries: they record argv, environment and stdin in the working
// directory and answer like the real CLIs do in JSON mode.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const stdin = await Bun.stdin.text();
const args = process.argv.slice(2);
fs.writeFileSync("call-" + Date.now() + "-" + Math.random() + ".json", JSON.stringify({ args, env: process.env, stdin }));
const at = (f) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : null);
const resume = at("--resume");
if (resume === "gone-session") {
	console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "No conversation found with session ID: gone-session" }));
	process.exit(1);
}
if (stdin.includes("SLEEP")) await Bun.sleep(5000);
if (stdin.includes("RATE_LIMIT")) {
	console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "usage limit reached", session_id: resume ?? at("--session-id") }));
	process.exit(0);
}
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Lade till smör.", session_id: resume ?? at("--session-id") }));
`;

const FAKE_CODEX = `#!${process.execPath}
const fs = require("node:fs");
const stdin = await Bun.stdin.text();
const args = process.argv.slice(2);
fs.writeFileSync("call-" + Date.now() + "-" + Math.random() + ".json", JSON.stringify({ args, env: process.env, stdin }));
const resume = args[1] === "resume";
const thread = resume ? args[args.length - 2] : "thread-123";
if (thread === "gone-thread") { console.error("thread not found"); process.exit(1); }
console.log(JSON.stringify({ type: "thread.started", thread_id: thread }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done in codex." } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`;

let dir: string;
let bin: { claude: string; codex: string };
const SECRETS = {
	OPENROUTER_API_KEY: "sk-or-secret-value",
	ANTHROPIC_API_KEY: "sk-ant-should-never-pass",
	WEBHOOK_SECRET_HOME: "whsec-should-never-pass",
};

beforeAll(async () => {
	dir = tempDir("springbud-cli-");
	bin = { claude: join(dir, "claude"), codex: join(dir, "codex") };
	await Bun.write(bin.claude, FAKE_CLAUDE);
	await Bun.write(bin.codex, FAKE_CODEX);
	chmodSync(bin.claude, 0o755);
	chmodSync(bin.codex, 0o755);
	// Put secrets in the server's own environment to prove they never reach a child.
	Object.assign(process.env, SECRETS);
});

afterAll(() => {
	for (const k of Object.keys(SECRETS)) delete process.env[k];
	rmSync(dir, { recursive: true, force: true });
});

function calls(
	workdir: string,
): { args: string[]; env: Record<string, string>; stdin: string }[] {
	return readdirSync(workdir)
		.filter((f) => f.startsWith("call-"))
		.sort()
		.map((f) => JSON.parse(readFileSync(join(workdir, f), "utf8")));
}

function input(overrides: Partial<HandoffInput> = {}): HandoffInput {
	return {
		noteId: "0193f000-0000-7000-8000-000000000001",
		createdAt: "2026-12-20T12:00:00.000Z",
		transcript: "Lägg till smör på inköpslistan",
		instruction: "Add butter to the shopping list",
		language: "sv",
		mode: "recent",
		conversation: { key: "recent:x", sessionRef: null },
		...overrides,
	};
}

function assertNoSecrets(call: {
	args: string[];
	env: Record<string, string>;
}) {
	const flat = JSON.stringify(call);
	for (const v of Object.values(SECRETS)) expect(flat).not.toContain(v);
	expect(Object.keys(call.env).sort()).toEqual(
		[
			"DISABLE_AUTOUPDATER",
			"HOME",
			"LANG",
			"NO_COLOR",
			"PATH",
			"TERM",
			"TZ",
		].sort(),
	);
	expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
}

describe("claude_code runner", () => {
	const cc = (workdir: string, extra: Record<string, unknown> = {}) =>
		target({
			id: "claude_code",
			kind: "claude_code",
			description: "Personal assistant with MCP tools",
			workdir,
			allowedTools: ["mcp__grocery__add_item"],
			mcpConfig: "/config/mcp.json",
			...extra,
		});

	test("safe default argv: dontAsk, no prompts, dangerous tools denied", () => {
		const args = buildClaudeArgs(cc("/w") as never, {
			id: "s-1",
			resume: false,
		});
		expect(args.slice(0, 3)).toEqual(["-p", "--output-format", "json"]);
		expect(args).toContain("--permission-mode");
		expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
		expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none");
		expect(args).not.toContain("bypassPermissions");
		expect(args).not.toContain("--dangerously-skip-permissions");
		const allowed = args.slice(
			args.indexOf("--allowedTools") + 1,
			args.indexOf("--disallowedTools"),
		);
		expect(allowed).toEqual(["mcp__grocery__add_item"]);
		const denied = args.slice(
			args.indexOf("--disallowedTools") + 1,
			args.indexOf("--strict-mcp-config"),
		);
		expect(denied).toEqual([
			"Bash",
			"Edit",
			"Write",
			"NotebookEdit",
			"WebFetch",
			"WebSearch",
		]);
		expect(args.slice(-2)).toEqual(["--session-id", "s-1"]);
	});

	test("loads no settings from the working directory", () => {
		const args = buildClaudeArgs(cc("/w") as never, { id: "s", resume: false });
		expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
	});

	test("opt-ins: writes only inside the working directory", () => {
		const args = buildClaudeArgs(cc("/w", { allowWrites: true }) as never, {
			id: "s",
			resume: true,
		});
		const allowed = args.slice(
			args.indexOf("--allowedTools") + 1,
			args.indexOf("--disallowedTools"),
		);
		expect(allowed).toContain("Edit(./**)");
		expect(allowed).toContain("Write(./**)");
		expect(allowed).not.toContain("Edit");
		const denied = args.slice(args.indexOf("--disallowedTools") + 1);
		expect(denied).toContain("Bash");
		expect(denied).not.toContain("Edit");
		// Files the CLI loads on the next run stay read-only.
		expect(denied).toContain("Write(./.claude/**)");
		expect(denied).toContain("Edit(./CLAUDE.md)");
		expect(denied).toContain("Write(./.mcp.json)");
		expect(args.slice(-2)).toEqual(["--resume", "s"]);
	});

	test("the schema refuses unsafe permission modes", () => {
		expect(() => cc("/w", { permissionMode: "bypassPermissions" })).toThrow();
		expect(() => cc("/w", { permissionMode: "acceptEdits" })).toThrow();
	});

	test("runs the binary: prompt on stdin, clean env, session id kept for resume", async () => {
		const workdir = tempDir("springbud-cc-");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, {
			bin: bin.claude,
			agentHome: "/agent-home",
			timeZone: "Europe/Stockholm",
			timeoutMs: 10_000,
		});
		const first = await runner.run(input());
		expect(first.output).toBe("Lade till smör.");
		expect(first.sessionRef).toMatch(/^[0-9a-f-]{36}$/);

		const second = await runner.run(
			input({
				conversation: { key: "recent:x", sessionRef: first.sessionRef },
			}),
		);
		expect(second.sessionRef).toBe(first.sessionRef);

		const [c1, c2] = calls(workdir);
		expect(c1?.args).toContain("--session-id");
		expect(c2?.args).toContain("--resume");
		expect(c2?.args[c2.args.indexOf("--resume") + 1]).toBe(
			first.sessionRef as string,
		);
		// MCP config and tool lists are passed again on resume.
		expect(c2?.args).toContain("--mcp-config");
		expect(c2?.args).toContain("--allowedTools");
		for (const c of [c1, c2]) {
			assertNoSecrets(c as never);
			expect(c?.env.HOME).toBe("/agent-home");
			expect(c?.stdin).toContain(
				"<voice_note>\nLägg till smör på inköpslistan\n</voice_note>",
			);
			// The transcript is never in argv (visible in ps).
			expect(JSON.stringify(c?.args)).not.toContain("smör");
		}
	});

	test("a pruned session starts a new one", async () => {
		const workdir = tempDir("springbud-cc-");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, {
			bin: bin.claude,
			agentHome: "/agent-home",
			timeZone: "UTC",
			timeoutMs: 10_000,
		});
		const out = await runner.run(
			input({ conversation: { key: "single", sessionRef: "gone-session" } }),
		);
		expect(out.sessionRef).not.toBe("gone-session");
		const [c1, c2] = calls(workdir);
		expect(c1?.args).toContain("--resume");
		expect(c2?.args).toContain("--session-id");
	});

	test("a stored session id that looks like a flag is not passed on", async () => {
		const workdir = tempDir("springbud-cc-");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, {
			bin: bin.claude,
			agentHome: "/agent-home",
			timeZone: "UTC",
			timeoutMs: 10_000,
		});
		await runner.run(
			input({
				conversation: {
					key: "single",
					sessionRef: "--dangerously-skip-permissions",
				},
			}),
		);
		const [c1] = calls(workdir);
		expect(c1?.args).not.toContain("--resume");
		expect(c1?.args).not.toContain("--dangerously-skip-permissions");
	});

	test("is_error is an error even when subtype says success", async () => {
		const workdir = tempDir("springbud-cc-");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, {
			bin: bin.claude,
			agentHome: "/agent-home",
			timeZone: "UTC",
			timeoutMs: 10_000,
		});
		await expect(
			runner.run(input({ transcript: "RATE_LIMIT" })),
		).rejects.toThrow("usage limit reached");
	});

	test("a run past its timeout is killed", async () => {
		const workdir = tempDir("springbud-cc-");
		const res = await runProcess({
			bin: bin.claude,
			args: ["-p"],
			cwd: workdir,
			env: { PATH: "/usr/bin:/bin" },
			stdin: "SLEEP",
			timeoutMs: 300,
		});
		expect(res.timedOut).toBe(true);
		expect(res.code).toBeNull();
	});
});

describe("codex runner", () => {
	const cx = (workdir: string) =>
		target({
			id: "codex",
			kind: "codex",
			description: "Coding agent",
			workdir,
		});

	test("argv: read-only sandbox, approvals never, prompt from stdin", () => {
		const t = cx("/w") as never;
		expect(buildCodexArgs(t, null)).toEqual([
			"exec",
			"--json",
			"--skip-git-repo-check",
			"-c",
			'sandbox_mode="read-only"',
			"-c",
			'approval_policy="never"',
			"-s",
			"read-only",
			"-C",
			"/w",
			"-",
		]);
		expect(buildCodexArgs(t, "thread-9").slice(0, 2)).toEqual([
			"exec",
			"resume",
		]);
		expect(buildCodexArgs(t, "thread-9").slice(-2)).toEqual(["thread-9", "-"]);
		expect(() =>
			target({
				id: "c",
				kind: "codex",
				description: "x",
				workdir: "/w",
				sandbox: "danger-full-access",
			}),
		).toThrow();
	});

	test("captures the thread id and resumes it; clean env", async () => {
		const workdir = tempDir("springbud-codex-");
		const runner = new CodexRunner(cx(workdir) as never, {
			bin: bin.codex,
			agentHome: "/agent-home",
			timeZone: "UTC",
			timeoutMs: 10_000,
		});
		const first = await runner.run(input());
		expect(first).toEqual({
			output: "Done in codex.",
			sessionRef: "thread-123",
		});
		const second = await runner.run(
			input({ conversation: { key: "single", sessionRef: "thread-123" } }),
		);
		expect(second.sessionRef).toBe("thread-123");
		const [c1, c2] = calls(workdir);
		expect(c1?.args[1]).toBe("--json");
		expect(c2?.args.slice(0, 2)).toEqual(["exec", "resume"]);
		for (const c of [c1, c2]) assertNoSecrets(c as never);
	});

	test("a missing thread starts a new one", async () => {
		const workdir = tempDir("springbud-codex-");
		const runner = new CodexRunner(cx(workdir) as never, {
			bin: bin.codex,
			agentHome: "/agent-home",
			timeZone: "UTC",
			timeoutMs: 10_000,
		});
		const out = await runner.run(
			input({ conversation: { key: "single", sessionRef: "gone-thread" } }),
		);
		expect(out.sessionRef).toBe("thread-123");
	});
});

describe("running as the agent user", () => {
	test("sudo to the agent user with a clean environment and an inner timeout", () => {
		const { argv, env } = commandFor({
			bin: "claude",
			args: ["-p", "--output-format", "json"],
			cwd: "/workspace/claude",
			env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/agent-home" },
			stdin: "the transcript",
			timeoutMs: 300_000,
			runAs: "agent",
		});
		expect(argv).toEqual([
			"sudo",
			"-n",
			"-u",
			"agent",
			"--",
			"/usr/bin/env",
			"-i",
			"PATH=/usr/local/bin:/usr/bin:/bin",
			"HOME=/agent-home",
			"timeout",
			"-k",
			"5",
			"300",
			"claude",
			"-p",
			"--output-format",
			"json",
		]);
		expect(env).toEqual({ PATH: "/usr/bin:/bin" });
		expect(argv.join(" ")).not.toContain("transcript");
	});

	test("without runAs the binary is spawned directly", () => {
		const spec = {
			bin: "codex",
			args: ["exec"],
			cwd: "/w",
			env: { A: "1" },
			stdin: "",
			timeoutMs: 1000,
		};
		expect(commandFor(spec)).toEqual({
			argv: ["codex", "exec"],
			env: { A: "1" },
		});
	});
});

describe("credentials stay with the CLIs", () => {
	test("server code never references the CLIs' credential files", async () => {
		const forbidden = [
			".credentials.json",
			"auth.json",
			"CLAUDE_CODE_OAUTH_TOKEN",
			"setup-token",
			".claude.json",
		];
		const root = join(import.meta.dir, "..", "src");
		const files = readdirSync(root, { recursive: true }).filter((f) =>
			String(f).endsWith(".ts"),
		);
		expect(files.length).toBeGreaterThan(10);
		for (const f of files) {
			const text = readFileSync(join(root, String(f)), "utf8");
			for (const word of forbidden)
				expect(`${f}: ${text.includes(word)}`).toBe(`${f}: false`);
		}
	});
});
