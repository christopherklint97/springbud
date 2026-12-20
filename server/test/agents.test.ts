import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createPairingCode, redeemPairingCode } from "../src/auth/tokens.ts";
import {
	AgentConnections,
	findDeviceCode,
	findLoginUrl,
	plainText,
	validLoginCode,
} from "../src/connections/agents.ts";
import { setLogLevel } from "../src/log.ts";
import { harness, req, tempDir } from "./helpers.ts";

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
let home: string;
let bins: { claude: string; codex: string };
const logged: string[] = [];
const original = { log: console.log, error: console.error };

beforeAll(async () => {
	dir = tempDir("springbud-agents-");
	home = join(dir, "agent-home");
	mkdirSync(home);
	bins = { claude: join(dir, "claude"), codex: join(dir, "codex") };
	await Bun.write(bins.claude, FAKE_CLAUDE);
	await Bun.write(bins.codex, FAKE_CODEX);
	chmodSync(bins.claude, 0o755);
	chmodSync(bins.codex, 0o755);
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
	return new AgentConnections({ bins, agentHome: home, timeZone: "UTC" });
}

async function until<T>(fn: () => T | null | undefined, ms = 5000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(20);
	}
}

describe("agent CLI sign-in relay", () => {
	test("Claude: shows the link, relays the pasted code, confirms with the CLI's status", async () => {
		const agents = relay();
		expect((await agents.status("claude")).connected).toBe(false);
		agents.start("claude");
		const view = await until(() =>
			agents.current("claude")?.state === "open_link"
				? agents.current("claude")
				: null,
		);
		expect(view?.url).toBe("https://claude.ai/oauth/authorize?z-abc");
		expect(view?.needsCode).toBe(true);
		expect(view?.method).toBe("subscription");

		const after = agents.submitCode("claude", GOOD_CODE);
		expect(after.state).toBe("verifying");
		await agents.settled("claude");
		expect(agents.current("claude")?.state).toBe("done");

		const status = await agents.status("claude");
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
			JSON.stringify(agents.current("claude")),
			JSON.stringify(status),
		].join("\n");
		expect(everything).not.toContain(GOOD_CODE);
		expect(everything).not.toContain("good-code");
		expect(everything).not.toContain(SECRET);

		const out = await agents.logout("claude");
		expect(out.connected).toBe(false);
	});

	test("Claude: a wrong code fails without echoing the code or the CLI output", async () => {
		const agents = relay();
		agents.start("claude", "console");
		await until(() => agents.current("claude")?.state === "open_link");
		expect(agents.current("claude")?.method).toBe("console");
		agents.submitCode("claude", "wrong-code-999");
		await agents.settled("claude");
		const view = agents.current("claude");
		expect(view?.state).toBe("failed");
		expect(JSON.stringify(view)).not.toContain("wrong-code-999");
		expect(logged.join("\n")).not.toContain("wrong-code-999");
		// A second code is refused once the login is over.
		expect(() => agents.submitCode("claude", GOOD_CODE)).toThrow();
	});

	test("Codex: shows the device link and code, then confirms", async () => {
		const agents = relay();
		agents.start("codex");
		const view = await until(() =>
			agents.current("codex")?.state === "open_link"
				? agents.current("codex")
				: null,
		);
		expect(view?.url).toBe("https://auth.openai.com/codex/device");
		expect(view?.userCode).toBe("WXYZ-12ABC");
		expect(view?.needsCode).toBe(false);
		expect(() => agents.submitCode("codex", "ABCD")).toThrow();
		await agents.settled("codex");
		expect(agents.current("codex")?.state).toBe("done");
		expect(agents.current("codex")?.userCode).toBeNull();
		const status = await agents.status("codex");
		expect(status.connected).toBe(true);
		expect(status.method).toBe("chatgpt");
		expect(JSON.stringify(status)).not.toContain(SECRET);
		expect(logged.join("\n")).not.toContain(SECRET);
		expect((await agents.logout("codex")).connected).toBe(false);
	});

	test("cancel stops the CLI", async () => {
		const agents = relay();
		agents.start("claude");
		await until(() => agents.current("claude")?.state === "open_link");
		expect(agents.cancel("claude")?.state).toBe("cancelled");
		await agents.settled("claude");
		expect(agents.current("claude")?.state).toBe("cancelled");
		expect(agents.current("claude")?.url).toBeNull();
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

describe("admin devices", () => {
	test("the first paired device is the admin; later ones are not", async () => {
		const h = harness();
		const first = redeemPairingCode(
			h.db,
			createPairingCode(h.db, "a", 10).code,
			undefined,
		);
		const second = redeemPairingCode(
			h.db,
			createPairingCode(h.db, "b", 10).code,
			undefined,
		);
		const third = redeemPairingCode(
			h.db,
			createPairingCode(h.db, "c", 10, Date.now(), true).code,
			undefined,
		);
		expect(first?.device.is_admin).toBe(1);
		expect(second?.device.is_admin).toBe(0);
		expect(third?.device.is_admin).toBe(1);

		const me = await h.app.fetch(req("/v1/me", { token: second?.token }));
		expect(((await me.json()) as { isAdmin: boolean }).isAdmin).toBe(false);
		const denied = await h.app.fetch(
			req("/v1/connections/agents", { token: second?.token }),
		);
		expect(denied.status).toBe(403);
		const denied2 = await h.app.fetch(
			req("/v1/connections/agents/claude/login", {
				method: "POST",
				token: second?.token,
			}),
		);
		expect(denied2.status).toBe(403);
	});

	test("the admin drives a sign-in through the API", async () => {
		const h = harness({ agents: relay() });
		const paired = redeemPairingCode(
			h.db,
			createPairingCode(h.db, "a", 10).code,
			undefined,
		);
		const token = paired?.token;
		const start = await h.app.fetch(
			req("/v1/connections/agents/claude/login", {
				method: "POST",
				token,
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
		);
		expect(start.status).toBe(202);
		const view = await (async () => {
			for (let i = 0; i < 200; i++) {
				const res = await h.app.fetch(
					req("/v1/connections/agents/claude/login", { token }),
				);
				const body = (await res.json()) as {
					login: { state: string; url: string };
				};
				if (body.login.state === "open_link") return body.login;
				await Bun.sleep(20);
			}
			throw new Error("no link");
		})();
		expect(view.url).toContain("https://claude.ai/");
		const code = await h.app.fetch(
			req("/v1/connections/agents/claude/login/code", {
				method: "POST",
				token,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code: GOOD_CODE }),
			}),
		);
		expect(code.status).toBe(202);
		const text = await code.text();
		expect(text).not.toContain(GOOD_CODE);
		await h.agents?.settled("claude");
		const list = await h.app.fetch(req("/v1/connections/agents", { token }));
		const body = (await list.json()) as {
			agents: { provider: string; connected: boolean }[];
		};
		expect(body.agents.find((a) => a.provider === "claude")?.connected).toBe(
			true,
		);
		expect(JSON.stringify(body)).not.toContain(SECRET);
		expect(logged.join("\n")).not.toContain(GOOD_CODE);
		await h.agents?.logout("claude");
	});
});
