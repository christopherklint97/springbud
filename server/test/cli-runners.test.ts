import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { buildClaudeArgs, ClaudeCodeRunner } from "../src/targets/claude.ts";
import { buildCodexArgs, CodexRunner } from "../src/targets/codex.ts";
import {
	type AgentAccount,
	agentAccount,
	appsConfigArg,
	commandFor,
	type HandoffInput,
	type Launch,
	MCP_CONFIG_ARG,
	RunSlots,
	type RunSpec,
	runProcess,
	userWorkdir,
} from "../src/targets/runner.ts";
import { target, tempDir } from "./helpers.ts";

/** The real launcher (docker/springbud-agent), run without sudo (AGENT_ISOLATION=none). */
const LAUNCHER = join(import.meta.dir, "..", "docker", "springbud-agent");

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
let launch: Launch;
let account: AgentAccount;
/** A configured target workdir inside the workspace root, unique per test. */
let n = 0;
const configured = (name: string) =>
	join(launch.workspaceRoot, `${name}-${++n}`);
/** Where that target runs for user 1. */
const effective = (workdir: string) => userWorkdir(workdir, account, launch);
const SECRETS = {
	OPENROUTER_API_KEY: "sk-or-secret-value",
	ANTHROPIC_API_KEY: "sk-ant-should-never-pass",
	WEBHOOK_SECRET_HOME: "whsec-should-never-pass",
};

beforeAll(async () => {
	dir = tempDir("springbud-cli-");
	const cliDir = join(dir, "cli");
	mkdirSync(cliDir);
	for (const [name, text] of [
		["claude", FAKE_CLAUDE],
		["codex", FAKE_CODEX],
	] as const) {
		await Bun.write(join(cliDir, name), text);
		chmodSync(join(cliDir, name), 0o755);
	}
	launch = {
		isolation: "none",
		launcher: LAUNCHER,
		homeRoot: join(dir, "agent-home"),
		workspaceRoot: join(dir, "workspace"),
		cliDir,
		timeZone: "Europe/Stockholm",
	};
	account = agentAccount(1, launch);
	mkdirSync(account.home, { recursive: true, mode: 0o700 });
	mkdirSync(account.workspace, { recursive: true, mode: 0o700 });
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
		user: { id: 1, name: "owner", account },
		...overrides,
	};
}

const CLEAN_ENV = [
	"DISABLE_AUTOUPDATER",
	"HOME",
	"LANG",
	"NO_COLOR",
	"PATH",
	"TERM",
	"TZ",
];

function assertNoSecrets(
	call: { args: string[]; env: Record<string, string> },
	extra: string[] = [],
) {
	const flat = JSON.stringify(call);
	for (const v of Object.values(SECRETS)) expect(flat).not.toContain(v);
	// PWD is the shell's own; nothing of the server's or the launcher's (SPRINGBUD_*, SUDO_*).
	expect(
		Object.keys(call.env)
			.filter((k) => k !== "PWD" && k !== "SHLVL" && k !== "_")
			.sort(),
	).toEqual([...CLEAN_ENV, ...extra].sort());
	expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
}

const opts = () => ({ launch, timeoutMs: 10_000 });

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
		const workdir = configured("claude");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, opts());
		const first = await runner.run(input());
		expect(first.output).toBe("Lade till smör.");
		expect(first.sessionRef).toMatch(/^[0-9a-f-]{36}$/);

		const second = await runner.run(
			input({
				conversation: { key: "recent:x", sessionRef: first.sessionRef },
			}),
		);
		expect(second.sessionRef).toBe(first.sessionRef);

		const [c1, c2] = calls(effective(workdir));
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
			// The user's own home, and the user's own copy of the working directory.
			expect(c?.env.HOME).toBe(account.home);
			expect(c?.env.PWD).toBe(effective(workdir));
			expect(c?.stdin).toContain(
				"<voice_note>\nLägg till smör på inköpslistan\n</voice_note>",
			);
			// The transcript is never in argv (visible in ps).
			expect(JSON.stringify(c?.args)).not.toContain("smör");
		}
	});

	test("a pruned session starts a new one", async () => {
		const workdir = configured("claude");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, opts());
		const out = await runner.run(
			input({ conversation: { key: "single", sessionRef: "gone-session" } }),
		);
		expect(out.sessionRef).not.toBe("gone-session");
		const [c1, c2] = calls(effective(workdir));
		expect(c1?.args).toContain("--resume");
		expect(c2?.args).toContain("--session-id");
	});

	test("a stored session id that looks like a flag is not passed on", async () => {
		const workdir = configured("claude");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, opts());
		await runner.run(
			input({
				conversation: {
					key: "single",
					sessionRef: "--dangerously-skip-permissions",
				},
			}),
		);
		const [c1] = calls(effective(workdir));
		expect(c1?.args).not.toContain("--resume");
		expect(c1?.args).not.toContain("--dangerously-skip-permissions");
	});

	test("is_error is an error even when subtype says success", async () => {
		const workdir = configured("claude");
		const runner = new ClaudeCodeRunner(cc(workdir) as never, opts());
		await expect(
			runner.run(input({ transcript: "RATE_LIMIT" })),
		).rejects.toThrow("usage limit reached");
	});

	test("a run past its timeout is killed", async () => {
		const workdir = effective(configured("claude"));
		const res = await runProcess({
			cli: "claude",
			args: ["-p"],
			workdir,
			stdin: "SLEEP",
			timeoutMs: 300,
			account,
			launch,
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
		const workdir = configured("codex");
		const runner = new CodexRunner(cx(workdir) as never, opts());
		const first = await runner.run(input());
		expect(first).toEqual({
			output: "Done in codex.",
			sessionRef: "thread-123",
		});
		const second = await runner.run(
			input({ conversation: { key: "single", sessionRef: "thread-123" } }),
		);
		expect(second.sessionRef).toBe("thread-123");
		const [c1, c2] = calls(effective(workdir));
		expect(c1?.args[1]).toBe("--json");
		expect(c2?.args.slice(0, 2)).toEqual(["exec", "resume"]);
		for (const c of [c1, c2]) assertNoSecrets(c as never);
	});

	test("a missing thread starts a new one", async () => {
		const workdir = configured("codex");
		const runner = new CodexRunner(cx(workdir) as never, opts());
		const out = await runner.run(
			input({ conversation: { key: "single", sessionRef: "gone-thread" } }),
		);
		expect(out.sessionRef).toBe("thread-123");
	});
});

describe("running as the user's own account", () => {
	const spec = (over: Partial<RunSpec> = {}): RunSpec => ({
		cli: "claude",
		args: ["-p", "--output-format", "json"],
		workdir: "/workspace/u2/claude",
		stdin: "the transcript",
		appsToken: "sbr_secret-run-token",
		timeoutMs: 300_000,
		account: {
			userId: 2,
			name: "sb-u2",
			home: "/agent-home/u2",
			workspace: "/workspace/u2",
		},
		launch: {
			isolation: "accounts",
			launcher: "/usr/local/libexec/springbud-agent",
			homeRoot: "/agent-home",
			workspaceRoot: "/workspace",
			cliDir: "/opt/agent-cli",
			timeZone: "Europe/Stockholm",
		},
		...over,
	});

	test("sudo to sb-u<id> runs only the launcher; the token is on stdin, not in argv", () => {
		const { argv, env, stdin } = commandFor(spec());
		expect(argv).toEqual([
			"sudo",
			"-n",
			"-u",
			"sb-u2",
			"--",
			"/usr/local/libexec/springbud-agent",
			"claude",
			"300",
			"Europe/Stockholm",
			"/workspace/u2/claude",
			"-p",
			"--output-format",
			"json",
		]);
		expect(env).toEqual({ PATH: "/usr/bin:/bin" });
		expect(argv.join(" ")).not.toContain("transcript");
		expect(argv.join(" ")).not.toContain("sbr_");
		expect(stdin).toBe("sbr_secret-run-token\nthe transcript");
	});

	test("no workdir runs in the home; no token is an empty first line", () => {
		const { argv, stdin } = commandFor(
			spec({ workdir: null, appsToken: null, stdin: "" }),
		);
		expect(argv[9]).toBe("-");
		expect(stdin).toBe("\n");
	});

	test("without isolation the launcher is run directly, told whose account it is", () => {
		const { argv, env } = commandFor(
			spec({ launch: { ...spec().launch, isolation: "none" } }),
		);
		expect(argv[0]).toBe("/usr/local/libexec/springbud-agent");
		expect(argv).not.toContain("sudo");
		expect(env).toEqual({
			PATH: "/usr/local/bin:/usr/bin:/bin",
			SPRINGBUD_ACCOUNT_ID: "2",
			SPRINGBUD_HOME_ROOT: "/agent-home",
			SPRINGBUD_WORKSPACE_ROOT: "/workspace",
			SPRINGBUD_CLI_DIR: "/opt/agent-cli",
		});
	});

	test("each user gets their own copy of a target's working directory", () => {
		const l = spec().launch;
		const a2 = agentAccount(2, l);
		expect(a2).toEqual({
			userId: 2,
			name: "sb-u2",
			home: "/agent-home/u2",
			workspace: "/workspace/u2",
		});
		expect(userWorkdir("/workspace/claude", a2, l)).toBe(
			"/workspace/u2/claude",
		);
		expect(userWorkdir("/workspace/claude", agentAccount(3, l), l)).toBe(
			"/workspace/u3/claude",
		);
		expect(() => userWorkdir("/srv/claude", a2, l)).toThrow(
			"not inside /workspace",
		);
		expect(() => userWorkdir("/workspace", a2, l)).toThrow();
		expect(() => userWorkdir("/workspace/../etc", a2, l)).toThrow();
	});
});

describe("the launcher (docker/springbud-agent)", () => {
	const run = (over: Partial<RunSpec>) =>
		runProcess({
			cli: "claude",
			args: ["-p"],
			workdir: null,
			stdin: "hello",
			timeoutMs: 10_000,
			account,
			launch,
			...over,
		});

	test("claude: the apps placeholder becomes a config file in the user's home", async () => {
		const workdir = effective(configured("claude"));
		const token = "sbr_abcDEF123_-xyz";
		const res = await run({
			workdir,
			args: ["-p", "--mcp-config", appsConfigArg("http://127.0.0.1:3311/mcp")],
			appsToken: token,
		});
		expect(res.code).toBe(0);
		const [c] = calls(workdir);
		const file = join(account.home, ".springbud", "apps-mcp.json");
		expect(c?.args).toEqual(["-p", "--mcp-config", file]);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			mcpServers: {
				springbud: {
					type: "http",
					url: "http://127.0.0.1:3311/mcp",
					headers: { Authorization: `Bearer ${token}` },
				},
			},
		});
		// The token is in neither argv nor the environment; the prompt arrives without it.
		expect(JSON.stringify(c?.args)).not.toContain(token);
		expect(JSON.stringify(c?.env)).not.toContain(token);
		expect(c?.stdin).toBe("hello");
		assertNoSecrets(c as never);
		expect(c?.env.HOME).toBe(account.home);
		expect(c?.env.TZ).toBe("Europe/Stockholm");
	});

	test("claude: the user's MCP config becomes a 0600 file in their own home", async () => {
		const workdir = effective(configured("claude"));
		const token = "sbr_withOwnMcp42";
		const config = JSON.stringify({
			mcpServers: {
				notes: {
					type: "http",
					url: "https://notes.example/mcp",
					headers: { Authorization: "Bearer own-mcp-secret" },
				},
			},
		});
		const res = await run({
			workdir,
			args: [
				"-p",
				"--strict-mcp-config",
				"--mcp-config",
				MCP_CONFIG_ARG,
				appsConfigArg("http://127.0.0.1:3311/mcp"),
			],
			appsToken: token,
			mcpConfig: config,
		});
		expect(res.code).toBe(0);
		const [c] = calls(workdir);
		const file = join(account.home, ".springbud", "mcp.json");
		expect(c?.args).toEqual([
			"-p",
			"--strict-mcp-config",
			"--mcp-config",
			file,
			join(account.home, ".springbud", "apps-mcp.json"),
		]);
		expect(readFileSync(file, "utf8")).toBe(config);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(join(account.home, ".springbud")).mode & 0o077).toBe(0);
		// Not in argv or the environment; the prompt arrives without the token and config lines.
		expect(JSON.stringify(c?.args)).not.toContain("own-mcp-secret");
		expect(JSON.stringify(c?.env)).not.toContain("own-mcp-secret");
		expect(c?.stdin).toBe("hello");
		assertNoSecrets(c as never);

		// A sign-in or status command leaves it; the next agent run without one removes it.
		expect((await run({ args: ["auth", "status"] })).code).toBe(0);
		expect(existsSync(file)).toBe(true);
		expect((await run({ workdir, args: ["-p"] })).code).toBe(0);
		expect(existsSync(file)).toBe(false);
	});

	test("refuses a missing or non-base64 MCP config line", async () => {
		// Hand-built stdin: the line is missing or not base64.
		for (const stdin of ["\n", "\n$(touch /tmp/x)\nhello"]) {
			const proc = Bun.spawn(
				[LAUNCHER, "claude", "10", "UTC", "-", "--mcp-config", MCP_CONFIG_ARG],
				{
					env: {
						PATH: "/usr/bin:/bin",
						SPRINGBUD_ACCOUNT_ID: "1",
						SPRINGBUD_HOME_ROOT: launch.homeRoot,
						SPRINGBUD_WORKSPACE_ROOT: launch.workspaceRoot,
						SPRINGBUD_CLI_DIR: launch.cliDir,
					},
					stdin: new TextEncoder().encode(stdin),
					stderr: "pipe",
				},
			);
			expect(await proc.exited).toBe(64);
			expect(await new Response(proc.stderr).text()).toContain("MCP");
		}
	});

	test("codex: the token is in its environment only", async () => {
		const workdir = effective(configured("codex"));
		const token = "sbr_codexToken987";
		const res = await run({
			cli: "codex",
			workdir,
			args: ["exec", "-"],
			appsToken: token,
		});
		expect(res.code).toBe(0);
		const [c] = calls(workdir);
		expect(c?.env.SPRINGBUD_MCP_TOKEN).toBe(token);
		expect(JSON.stringify(c?.args)).not.toContain(token);
		expect(c?.stdin).toBe("hello");
		assertNoSecrets(c as never, ["SPRINGBUD_MCP_TOKEN"]);
	});

	test("SUDO_* and the launcher's own variables never reach the CLI", async () => {
		const workdir = effective(configured("claude"));
		expect((await run({ workdir })).code).toBe(0);
		const [c] = calls(workdir);
		for (const k of Object.keys(c?.env ?? {}))
			expect(k.startsWith("SPRINGBUD_") || k.startsWith("SUDO_")).toBe(false);
	});

	test("refuses a working directory outside the user's workspace", async () => {
		for (const workdir of [
			join(launch.workspaceRoot, "u2", "claude"),
			join(launch.workspaceRoot, "claude"),
			join(dir, "elsewhere"),
			"/tmp",
		]) {
			const res = await run({ workdir });
			expect(res.code).toBe(64);
			expect(res.stderr).toContain("outside the user's workspace");
		}
		expect(existsSync(join(launch.workspaceRoot, "u2"))).toBe(false);
	});

	test("refuses .. and . in the working directory", async () => {
		for (const workdir of [
			join(account.workspace, "x", "..", "..", "u2"),
			`${account.workspace}/a/../../u2`,
			`${account.workspace}/./x`,
		]) {
			const res = await run({ workdir });
			expect(res.code).toBe(64);
		}
		expect(existsSync(join(launch.workspaceRoot, "u2"))).toBe(false);
	});

	test("refuses a bad token line, a foreign apps URL and a missing home", async () => {
		const bad = await run({ appsToken: "not a token; rm -rf /" });
		expect(bad.code).toBe(64);
		expect(bad.stderr).toContain("bad token");
		const other = await run({
			appsToken: "sbr_x",
			args: ["--mcp-config", "@springbud-apps:http://evil.example/mcp"],
		});
		expect(other.code).toBe(64);
		expect(other.stderr).toContain("bad apps URL");
		const noToken = await run({
			args: ["--mcp-config", appsConfigArg("http://127.0.0.1:3311/mcp")],
		});
		expect(noToken.code).toBe(64);
		const ghost = await run({ account: agentAccount(77, launch) });
		expect(ghost.code).toBe(64);
		expect(ghost.stderr).toContain("home is missing");
	});

	test("refuses a CLI other than claude or codex", async () => {
		const res = await run({ cli: "sh" as never });
		expect(res.code).toBe(64);
	});
});

describe("run slots", () => {
	const gate = () => {
		let open = () => {};
		const p = new Promise<void>((r) => {
			open = r;
		});
		return { p, open: () => open() };
	};

	test("one run per user at a time, at most N CLI runs across users", async () => {
		const slots = new RunSlots(2);
		const order: string[] = [];
		const g = { a1: gate(), b: gate(), c: gate() };
		const job = (name: string, wait: Promise<void>) => async () => {
			order.push(`start ${name}`);
			await wait;
			order.push(`end ${name}`);
		};
		const runs = [
			slots.run(1, true, job("a1", g.a1.p)),
			slots.run(1, true, job("a2", Promise.resolve())),
			slots.run(2, true, job("b", g.b.p)),
			slots.run(3, true, job("c", g.c.p)),
		];
		await Bun.sleep(5);
		// a2 waits for a1 (same user); c waits for a CLI slot.
		expect(order).toEqual(["start a1", "start b"]);
		expect(slots.cliRunning).toBe(2);
		g.b.open();
		await Bun.sleep(5);
		expect(order).toContain("start c");
		expect(order).not.toContain("start a2");
		g.a1.open();
		g.c.open();
		await Promise.all(runs);
		expect(order.indexOf("start a2")).toBeGreaterThan(order.indexOf("end a1"));
		expect(slots.cliRunning).toBe(0);
	});

	test("webhooks take the user's turn but no CLI slot", async () => {
		const slots = new RunSlots(1);
		const g = gate();
		const started: string[] = [];
		const cli = slots.run(1, true, async () => {
			started.push("cli");
			await g.p;
		});
		await slots.run(2, false, async () => {
			started.push("hook");
		});
		expect(started).toEqual(["cli", "hook"]);
		// The same user's webhook waits for that user's CLI run.
		let mine = false;
		const own = slots.run(1, false, async () => {
			mine = true;
		});
		await Bun.sleep(5);
		expect(mine).toBe(false);
		g.open();
		await Promise.all([cli, own]);
		expect(mine).toBe(true);
	});

	test("a failed run frees its slots", async () => {
		const slots = new RunSlots(1);
		await expect(
			slots.run(1, true, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await slots.run(1, true, async () => "next")).toBe("next");
		expect(slots.cliRunning).toBe(0);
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
