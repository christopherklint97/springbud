import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import {
	AgentConnections,
	findDeviceCode,
	findLoginUrl,
	plainText,
	spawnProc,
	validLoginCode,
} from "../src/connections/agents.ts";
import { setLogLevel } from "../src/log.ts";
import {
	type AgentAccount,
	agentAccount,
	type Launch,
} from "../src/targets/runner.ts";
import { harness, pairDevice, req, tempDir, user } from "./helpers.ts";

// Fake CLIs that behave like the real ones' sign-in flows (as checked against the bundled
// versions): `claude auth login` prints a link and waits for a pasted code on stdin;
// `codex login --device-auth` prints a link and a device code, then finishes on its own. On
// success each writes a credentials file with a secret into its HOME.
const SECRET = "sk-ant-oat01-NEVER-LEAVE-THE-CLI";
const GOOD_CODE = "good-code-123#state-456";

const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const home = process.env.HOME;
const cred = home + "/.claude/.credentials.json";
const [a, b, c] = process.argv.slice(2);
if (a === "auth" && b === "login") {
	process.stdout.write("Opening browser to sign in\\u2026\\r\\nIf the browser didn't open, visit:\\r\\n\\u001b]8;;https://claude.ai/oauth/authorize?z-abc\\u001b\\\\https://claude.ai/oauth/authorize?z-abc\\u001b]8;;\\u001b\\\\\\r\\nPaste code here if prompted > ");
	let input = "";
	for await (const chunk of Bun.stdin.stream()) { input += new TextDecoder().decode(chunk); if (input.includes("\\n")) break; }
	if (input.trim() === ${JSON.stringify(GOOD_CODE)}) {
		fs.mkdirSync(home + "/.claude", { recursive: true });
		fs.writeFileSync(cred, JSON.stringify({ claudeAiOauth: { accessToken: ${JSON.stringify(SECRET)} } }));
		console.log("Login successful.");
		process.exit(0);
	}
	console.error("OAuth error: invalid code " + input.trim());
	process.exit(1);
}
if (a === "auth" && b === "status") {
	const ok = fs.existsSync(cred);
	console.log(JSON.stringify(ok ? { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", token: ${JSON.stringify(SECRET)} } : { loggedIn: false, authMethod: "none" }, null, 2));
	process.exit(ok ? 0 : 1);
}
if (a === "auth" && b === "logout") { fs.rmSync(cred, { force: true }); console.log("Successfully logged out"); process.exit(0); }
process.exit(2);
`;

const FAKE_CODEX = `#!${process.execPath}
const fs = require("node:fs");
const home = process.env.HOME;
const cred = home + "/.codex/auth.json";
const [a, b] = process.argv.slice(2);
if (a === "login" && b === "--device-auth") {
	console.log("\\nWelcome to Codex [v\\u001b[90m0.162.1\\u001b[0m]\\n\\nFollow these steps to sign in with ChatGPT using device code authorization:\\n\\n1. Open this link in your browser and sign in to your account\\n   \\u001b[94mhttps://auth.openai.com/codex/device\\u001b[0m\\n\\n2. Enter this one-time code \\u001b[90m(expires in 15 minutes)\\u001b[0m\\n   \\u001b[94mWXYZ-12ABC\\u001b[0m\\n");
	await Bun.sleep(300);
	fs.mkdirSync(home + "/.codex", { recursive: true });
	fs.writeFileSync(cred, JSON.stringify({ tokens: { access_token: ${JSON.stringify(SECRET)} } }));
	console.log("Successfully logged in");
	process.exit(0);
}
if (a === "login" && b === "status") {
	if (fs.existsSync(cred)) { console.error("Logged in using ChatGPT"); process.exit(0); }
	console.error("Not logged in"); process.exit(1);
}
if (a === "logout") { fs.rmSync(cred, { force: true }); console.log("Successfully logged out"); process.exit(0); }
process.exit(2);
`;

let dir: string;
let launch: Launch;
/** User 1's and user 2's agent accounts. */
let A: AgentAccount;
let B: AgentAccount;
const logged: string[] = [];
const original = { log: console.log, error: console.error };

beforeAll(async () => {
	dir = tempDir("springbud-agents-");
	const cliDir = join(dir, "cli");
	mkdirSync(cliDir);
	await Bun.write(join(cliDir, "claude"), FAKE_CLAUDE);
	await Bun.write(join(cliDir, "codex"), FAKE_CODEX);
	chmodSync(join(cliDir, "claude"), 0o755);
	chmodSync(join(cliDir, "codex"), 0o755);
	// The real launcher, without sudo: each user's CLI runs in that user's own home.
	launch = {
		isolation: "none",
		launcher: join(import.meta.dir, "..", "docker", "springbud-agent"),
		homeRoot: join(dir, "agent-home"),
		workspaceRoot: join(dir, "workspace"),
		cliDir,
		timeZone: "UTC",
	};
	A = agentAccount(1, launch);
	B = agentAccount(2, launch);
	for (const a of [A, B]) mkdirSync(a.home, { recursive: true, mode: 0o700 });
	// Capture every log line, at the most verbose level.
	setLogLevel("debug", false);
	console.log = (...a: unknown[]) => logged.push(a.join(" "));
	console.error = (...a: unknown[]) => logged.push(a.join(" "));
});

afterAll(() => {
	console.log = original.log;
	console.error = original.error;
	setLogLevel("error", true);
	rmSync(dir, { recursive: true, force: true });
});

function relay(): AgentConnections {
	return new AgentConnections({ launch });
}

async function until<T>(
	fn: () =>
		| T
		| null
		| undefined
		| false
		| Promise<T | null | undefined | false>,
	ms = 5000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(20);
	}
}

describe("agent CLI sign-in relay", () => {
	test("Claude: shows the link, relays the pasted code, confirms with the CLI's status", async () => {
		const agents = relay();
		expect((await agents.status(A, "claude")).connected).toBe(false);
		agents.start(A, "claude");
		const view = await until(() =>
			agents.current(1, "claude")?.state === "open_link"
				? agents.current(1, "claude")
				: null,
		);
		expect(view?.url).toBe("https://claude.ai/oauth/authorize?z-abc");
		expect(view?.needsCode).toBe(true);
		expect(view?.method).toBe("subscription");

		const after = agents.submitCode(1, "claude", GOOD_CODE);
		expect(after.state).toBe("verifying");
		await agents.settled(1, "claude");
		expect(agents.current(1, "claude")?.state).toBe("done");

		const status = await agents.status(A, "claude");
		expect(status).toEqual({
			provider: "claude",
			connected: true,
			method: "claude.ai",
			plan: "max",
			error: null,
		});

		// The code and the CLI's secret appear in no log line and no API view.
		const everything = [
			...logged,
			JSON.stringify(agents.current(1, "claude")),
			JSON.stringify(status),
		].join("\n");
		expect(everything).not.toContain(GOOD_CODE);
		expect(everything).not.toContain("good-code");
		expect(everything).not.toContain(SECRET);

		const out = await agents.logout(A, "claude");
		expect(out.connected).toBe(false);
	});

	test("Claude: a wrong code fails without echoing the code or the CLI output", async () => {
		const agents = relay();
		agents.start(A, "claude", "console");
		await until(() => agents.current(1, "claude")?.state === "open_link");
		expect(agents.current(1, "claude")?.method).toBe("console");
		agents.submitCode(1, "claude", "wrong-code-999");
		await agents.settled(1, "claude");
		const view = agents.current(1, "claude");
		expect(view?.state).toBe("failed");
		expect(JSON.stringify(view)).not.toContain("wrong-code-999");
		expect(logged.join("\n")).not.toContain("wrong-code-999");
		// A second code is refused once the login is over.
		expect(() => agents.submitCode(1, "claude", GOOD_CODE)).toThrow();
	});

	test("Codex: shows the device link and code, then confirms", async () => {
		const agents = relay();
		agents.start(A, "codex");
		const view = await until(() =>
			agents.current(1, "codex")?.state === "open_link"
				? agents.current(1, "codex")
				: null,
		);
		expect(view?.url).toBe("https://auth.openai.com/codex/device");
		expect(view?.userCode).toBe("WXYZ-12ABC");
		expect(view?.needsCode).toBe(false);
		expect(() => agents.submitCode(1, "codex", "ABCD")).toThrow();
		await agents.settled(1, "codex");
		expect(agents.current(1, "codex")?.state).toBe("done");
		expect(agents.current(1, "codex")?.userCode).toBeNull();
		const status = await agents.status(A, "codex");
		expect(status.connected).toBe(true);
		expect(status.method).toBe("chatgpt");
		expect(JSON.stringify(status)).not.toContain(SECRET);
		expect(logged.join("\n")).not.toContain(SECRET);
		expect((await agents.logout(A, "codex")).connected).toBe(false);
	});

	test("cancel stops the CLI", async () => {
		const agents = relay();
		agents.start(A, "claude");
		await until(() => agents.current(1, "claude")?.state === "open_link");
		expect(agents.cancel(1, "claude")?.state).toBe("cancelled");
		await agents.settled(1, "claude");
		expect(agents.current(1, "claude")?.state).toBe("cancelled");
		expect(agents.current(1, "claude")?.url).toBeNull();
	});

	test("links only from the providers' own hosts", () => {
		const raw =
			"visit \u001b]8;;https://evil.example/x\u001b\\https://evil.example/x\u001b]8;;\u001b\\ or https://claude.ai.evil.example/a";
		expect(findLoginUrl("claude", plainText(raw))).toBeNull();
		expect(
			findLoginUrl("claude", "go to https://claude.ai/oauth/authorize?x=1."),
		).toBe("https://claude.ai/oauth/authorize?x=1");
		expect(findLoginUrl("codex", "https://claude.ai/x")).toBeNull();
		expect(findDeviceCode("code: ABCD-EFGHI")).toBe("ABCD-EFGHI");
		expect(validLoginCode("abc def")).toBe(false);
		expect(validLoginCode("abc\n")).toBe(false);
		expect(validLoginCode(GOOD_CODE)).toBe(true);
	});
});

describe("the sign-in relay never touches the CLIs' credentials", () => {
	test("no server source file names a credential file of the CLIs", async () => {
		const src = join(import.meta.dir, "..", "src");
		const glob = new Bun.Glob("**/*.ts");
		for await (const f of glob.scan(src)) {
			const text = readFileSync(join(src, f), "utf8");
			expect(text).not.toMatch(/\.credentials\.json|auth\.json|\.codex\//);
		}
	});
});

describe("each user signs in as their own account", () => {
	test("a sign-in lands in that user's home only", async () => {
		const agents = relay();
		agents.start(A, "codex");
		await agents.settled(1, "codex");
		expect(agents.current(1, "codex")?.state).toBe("done");
		expect(existsSync(join(A.home, ".codex"))).toBe(true);
		expect(existsSync(join(B.home, ".codex"))).toBe(false);
		expect((await agents.status(A, "codex")).connected).toBe(true);
		expect((await agents.status(B, "codex")).connected).toBe(false);
		// B's login state is B's own.
		expect(agents.current(2, "codex")).toBeNull();
		await agents.logout(A, "codex");
	});

	test("with isolation, every CLI command is sudo -u sb-u<id> running the launcher", async () => {
		const seen: {
			argv: string[];
			env: Record<string, string>;
			stdin: string;
		}[] = [];
		const accounts: Launch = {
			...launch,
			isolation: "accounts",
		};
		const agents = new AgentConnections({
			launch: accounts,
			// Record the command, then run it the way sudo would: as the launcher, for that user.
			spawn: (argv, env, stdin) => {
				seen.push({ argv, env, stdin });
				expect(argv.slice(0, 3)).toEqual(["sudo", "-n", "-u"]);
				const id = (argv[3] as string).replace("sb-u", "");
				return spawnProc(
					argv.slice(5),
					{
						PATH: "/usr/local/bin:/usr/bin:/bin",
						SPRINGBUD_ACCOUNT_ID: id,
						SPRINGBUD_HOME_ROOT: launch.homeRoot,
						SPRINGBUD_WORKSPACE_ROOT: launch.workspaceRoot,
						SPRINGBUD_CLI_DIR: launch.cliDir,
					},
					stdin,
				);
			},
		});
		const b = agentAccount(2, accounts);
		agents.start(b, "codex");
		await agents.settled(2, "codex");
		expect((await agents.status(b, "codex")).connected).toBe(true);
		await agents.logout(b, "codex");
		expect(seen.length).toBeGreaterThanOrEqual(4);
		for (const c of seen) {
			expect(c.argv.slice(0, 7)).toEqual([
				"sudo",
				"-n",
				"-u",
				"sb-u2",
				"--",
				launch.launcher,
				"codex",
			]);
			// Sign-ins run in the home (no workdir) and with no apps token.
			expect(c.argv[9]).toBe("-");
			expect(c.env).toEqual({ PATH: "/usr/bin:/bin" });
			expect(c.stdin).toBe("\n");
		}
		expect(seen.map((c) => c.argv.slice(10).join(" "))).toEqual(
			expect.arrayContaining(["login --device-auth", "login status", "logout"]),
		);
		expect(existsSync(join(B.home, ".codex", "auth.json"))).toBe(false);
	});

	test("over the API: any user signs in, and nobody sees or drives another's sign-in", async () => {
		const h = harness({ agents: relay() });
		const a = pairDevice(h);
		const b = pairDevice(h, { user: user(h, "Member") });
		expect(b.user.id).toBe(2);
		expect(b.user.is_admin).toBe(0);
		const json = { "Content-Type": "application/json" };
		const get = async (token: string, path: string) =>
			(await (await h.app.fetch(req(path, { token }))).json()) as {
				login: { state: string; url: string } | null;
			};

		// A non-admin starts their own sign-in.
		const start = await h.app.fetch(
			req("/v1/connections/agents/claude/login", {
				method: "POST",
				token: b.token,
				headers: json,
				body: "{}",
			}),
		);
		expect(start.status).toBe(202);
		const view = await until(async () => {
			const body = await get(b.token, "/v1/connections/agents/claude/login");
			return body.login?.state === "open_link" ? body.login : null;
		});
		expect(view.url).toContain("https://claude.ai/");

		// A sees nothing of it, and cannot paste a code into it or cancel it.
		expect(
			(await get(a.token, "/v1/connections/agents/claude/login")).login,
		).toBeNull();
		const list = (await (
			await h.app.fetch(req("/v1/connections/agents", { token: a.token }))
		).json()) as { agents: { provider: string; login: unknown }[] };
		expect(list.agents.every((x) => x.login === null)).toBe(true);
		const code = await h.app.fetch(
			req("/v1/connections/agents/claude/login/code", {
				method: "POST",
				token: a.token,
				headers: json,
				body: JSON.stringify({ code: GOOD_CODE }),
			}),
		);
		expect(code.status).toBe(409);
		const cancel = await h.app.fetch(
			req("/v1/connections/agents/claude/login", {
				method: "DELETE",
				token: a.token,
			}),
		);
		expect(((await cancel.json()) as { login: unknown }).login).toBeNull();
		expect(
			(await get(b.token, "/v1/connections/agents/claude/login")).login?.state,
		).toBe("open_link");

		// B finishes; the sign-in is B's alone.
		const mine = await h.app.fetch(
			req("/v1/connections/agents/claude/login/code", {
				method: "POST",
				token: b.token,
				headers: json,
				body: JSON.stringify({ code: GOOD_CODE }),
			}),
		);
		expect(mine.status).toBe(202);
		expect(await mine.text()).not.toContain(GOOD_CODE);
		await h.agents?.settled(2, "claude");
		const status = async (token: string) =>
			(
				(await (
					await h.app.fetch(req("/v1/connections/agents", { token }))
				).json()) as { agents: { provider: string; connected: boolean }[] }
			).agents.find((x) => x.provider === "claude")?.connected;
		expect(await status(b.token)).toBe(true);
		expect(await status(a.token)).toBe(false);
		expect(existsSync(join(B.home, ".claude", ".credentials.json"))).toBe(true);
		expect(existsSync(join(A.home, ".claude", ".credentials.json"))).toBe(
			false,
		);
		expect(logged.join("\n")).not.toContain(GOOD_CODE);
		expect(logged.join("\n")).not.toContain(SECRET);

		// A signing out does not sign B out.
		await h.app.fetch(
			req("/v1/connections/agents/claude/logout", {
				method: "POST",
				token: a.token,
			}),
		);
		expect(await status(b.token)).toBe(true);
		await h.agents?.logout(B, "claude");
		expect(await status(b.token)).toBe(false);
	});

	test("stopUser cancels only that user's sign-ins", async () => {
		const agents = relay();
		agents.start(A, "claude");
		agents.start(B, "claude");
		await until(() => agents.current(1, "claude")?.state === "open_link");
		await until(() => agents.current(2, "claude")?.state === "open_link");
		agents.stopUser(2);
		expect(agents.current(2, "claude")).toBeNull();
		expect(agents.current(1, "claude")?.state).toBe("open_link");
		agents.cancel(1, "claude");
		await agents.settled(1, "claude");
	});
});
