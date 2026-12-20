import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SecretBox, SecretBoxError } from "../src/apps/crypto.ts";
import type { ClaudeTargetConfig } from "../src/config.ts";
import { ClaudeCodeRunner } from "../src/targets/claude.ts";
import {
	effectiveMcpConfig,
	getMcpOverride,
	MAX_SERVERS,
	McpConfigError,
	mergeMcp,
	parseMcpOverride,
	readDefaultMcp,
} from "../src/targets/mcp.ts";
import {
	agentAccount,
	commandFor,
	type HandoffInput,
	type Launch,
	MCP_CONFIG_ARG,
} from "../src/targets/runner.ts";
import {
	type Harness,
	harness,
	pairDevice,
	req,
	target,
	tempDir,
	toolCall,
	user,
	WEBHOOK,
} from "./helpers.ts";

const KEY = "a".repeat(64);
const SECRET = "Bearer personal-secret-of-a";

function defaultFile(): string {
	const file = join(tempDir("springbud-mcp-"), "mcp.json");
	writeFileSync(
		file,
		JSON.stringify({
			mcpServers: {
				grocery: { type: "http", url: "https://grocery.example/mcp" },
				local: { type: "stdio", command: "/usr/local/bin/notes-mcp" },
			},
		}),
	);
	return file;
}

const claude = (mcpConfig?: string) =>
	target({
		id: "assistant",
		kind: "claude_code",
		description: "Personal assistant",
		workdir: "/workspace/claude",
		...(mcpConfig ? { mcpConfig } : {}),
	}) as ClaudeTargetConfig;

const own = {
	mcpServers: {
		grocery: {
			type: "http",
			url: "https://grocery.example/a/mcp",
			headers: { Authorization: SECRET },
		},
		calendar: { type: "sse", url: "https://cal.example/sse" },
	},
};

async function api<T = Record<string, unknown>>(
	h: Harness,
	token: string,
	path: string,
	init: { method?: string; json?: unknown; body?: string } = {},
): Promise<{ status: number; body: T }> {
	const body =
		init.body ?? (init.json !== undefined ? JSON.stringify(init.json) : null);
	const res = await h.app.fetch(
		req(path, {
			method: init.method ?? "GET",
			token,
			...(body !== null
				? { headers: { "Content-Type": "application/json" }, body }
				: {}),
		}),
	);
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

function household(opts: { box?: SecretBox | null; mcpConfig?: string } = {}) {
	const h = harness({
		targets: [claude(opts.mcpConfig), WEBHOOK],
		box: opts.box === undefined ? SecretBox.fromEnv(KEY) : opts.box,
	});
	const a = pairDevice(h); // user 1, an admin
	const b = pairDevice(h, { user: user(h, "Member") });
	return { h, a, b };
}

describe("validation", () => {
	const fails = (v: unknown, msg: RegExp) =>
		expect(() => parseMcpOverride(v)).toThrow(msg);

	test("accepts remote servers and drops nothing it needs", () => {
		expect(parseMcpOverride(own)).toEqual(own as never);
	});

	test("rejects commands, plain http, the reserved name and odd shapes", () => {
		fails(
			{ mcpServers: { x: { type: "stdio", command: "/bin/sh" } } },
			/only remote servers/,
		);
		fails({ mcpServers: { x: { command: "/bin/sh" } } }, /only remote/);
		fails(
			{
				mcpServers: {
					x: { type: "http", url: "https://a.example", command: "sh" },
				},
			},
			/unknown field "command"/,
		);
		fails(
			{ mcpServers: { x: { type: "http", url: "http://a.example/mcp" } } },
			/must be https/,
		);
		fails(
			{ mcpServers: { x: { type: "http", url: "not a url" } } },
			/not a URL/,
		);
		for (const name of ["springbud", "Springbud"])
			fails(
				{ mcpServers: { [name]: { type: "http", url: "https://a.example" } } },
				/reserved/,
			);
		fails(
			{ mcpServers: { "a b": { type: "http", url: "https://a.example" } } },
			/letters, digits/,
		);
		fails(
			{
				mcpServers: {
					x: { type: "http", url: "https://a.example", headers: { A: 1 } },
				},
			},
			/headers/,
		);
		fails(
			{
				mcpServers: {
					x: {
						type: "http",
						url: "https://a.example",
						headers: { A: "x\r\nInjected: 1" },
					},
				},
			},
			/headers/,
		);
		fails({ servers: {} }, /mcpServers/);
		fails([], /mcpServers/);
		fails(null, /mcpServers/);
	});

	test("rejects too many servers and oversize configs", () => {
		const many = Object.fromEntries(
			Array.from({ length: MAX_SERVERS + 1 }, (_, i) => [
				`s${i}`,
				{ type: "http", url: "https://a.example" },
			]),
		);
		fails({ mcpServers: many }, /At most 20/);
		fails(
			{
				mcpServers: {
					x: {
						type: "http",
						url: "https://a.example",
						headers: { A: "x".repeat(17 * 1024) },
					},
				},
			},
			/larger than 16 KB/,
		);
	});
});

describe("merge", () => {
	test("the user's servers replace defaults of the same name; the rest stay", () => {
		const t = claude(defaultFile());
		const merged = mergeMcp(readDefaultMcp(t), parseMcpOverride(own));
		expect(merged.mcpServers).toEqual({
			grocery: own.mcpServers.grocery,
			local: { type: "stdio", command: "/usr/local/bin/notes-mcp" },
			calendar: own.mcpServers.calendar,
		});
	});

	test("without a default file, the override alone", () => {
		expect(mergeMcp(readDefaultMcp(claude()), parseMcpOverride(own))).toEqual(
			own as never,
		);
	});
});

describe("the API", () => {
	test("each user reads and writes only their own; admins see no one else's", async () => {
		const { h, a, b } = household({ mcpConfig: defaultFile() });
		const put = await api(h, a.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: own,
		});
		expect(put.status).toBe(200);
		expect(put.body).toEqual({ hasDefault: true, override: own });

		expect((await api(h, a.token, "/v1/targets/assistant/mcp")).body).toEqual({
			hasDefault: true,
			override: own,
		});
		// The admin's override is not the member's, and the member's API has no way to name
		// another user.
		const other = await api(h, b.token, "/v1/targets/assistant/mcp");
		expect(other.body).toEqual({ hasDefault: true, override: null });
		expect(JSON.stringify(other.body)).not.toContain(SECRET);

		const bOwn = {
			mcpServers: { notes: { type: "http", url: "https://notes.example/b" } },
		};
		await api(h, b.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: bOwn,
		});
		// The admin still sees only their own.
		expect(
			(await api(h, a.token, "/v1/targets/assistant/mcp")).body.override,
		).toEqual(own);
		const adminView = await api(h, a.token, "/v1/users");
		expect(JSON.stringify(adminView.body)).not.toContain("notes.example");

		const del = await api(h, b.token, "/v1/targets/assistant/mcp", {
			method: "DELETE",
		});
		expect(del.body).toEqual({ hasDefault: true, override: null });
		expect(
			(await api(h, a.token, "/v1/targets/assistant/mcp")).body.override,
		).toEqual(own);
	});

	test("400 for invalid configs, 404 for unknown and non-Claude targets", async () => {
		const { h, a } = household();
		const bad = await api(h, a.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: { mcpServers: { x: { type: "stdio", command: "sh" } } },
		});
		expect(bad.status).toBe(400);
		expect(bad.body.message).toContain("only remote servers");
		const notJson = await api(h, a.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			body: "{nope",
		});
		expect(notJson.status).toBe(400);
		for (const id of ["home", "nothere"])
			expect((await api(h, a.token, `/v1/targets/${id}/mcp`)).status).toBe(404);
		const anon = await h.app.fetch(req("/v1/targets/assistant/mcp"));
		expect(anon.status).toBe(401);
		expect((await api(h, a.token, "/v1/targets/assistant/mcp")).body).toEqual({
			hasDefault: false,
			override: null,
		});
	});

	test("without SECRETS_KEY, saving answers 409", async () => {
		const { h, a } = household({ box: null });
		const res = await api(h, a.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: own,
		});
		expect(res.status).toBe(409);
		expect(res.body.message).toContain("SECRETS_KEY");
		expect(
			(await api(h, a.token, "/v1/targets/assistant/mcp")).body.override,
		).toBeNull();
	});

	test("sealed at rest and bound to the user and target", async () => {
		const { h, a, b } = household();
		await api(h, a.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: own,
		});
		const row = h.db
			.query("SELECT config_enc FROM mcp_overrides WHERE user_id = ?")
			.get(a.user.id) as { config_enc: string };
		expect(row.config_enc.startsWith("v1:")).toBe(true);
		expect(row.config_enc).not.toContain("personal-secret");
		expect(row.config_enc).not.toContain("grocery");
		// A sealed value copied to another user's row does not open.
		h.db
			.query(
				"INSERT INTO mcp_overrides (user_id, target_id, config_enc, updated_at) VALUES (?, 'assistant', ?, 0)",
			)
			.run(b.user.id, row.config_enc);
		expect(() =>
			getMcpOverride(h.db, SecretBox.fromEnv(KEY), b.user.id, "assistant"),
		).toThrow(SecretBoxError);
	});

	test("deleting a user removes their overrides", async () => {
		const { h, a, b } = household();
		await api(h, b.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: own,
		});
		await h.accounts.ensure(b.user);
		const del = await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "DELETE",
			json: { confirm: "member" },
		});
		expect(del.status).toBe(200);
		expect(
			h.db
				.query("SELECT COUNT(*) AS n FROM mcp_overrides WHERE user_id = ?")
				.get(b.user.id),
		).toEqual({ n: 0 });
	});

	test("the rows also go with the user through the foreign key", async () => {
		const { h, b } = household();
		await api(h, b.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: own,
		});
		h.db.query("DELETE FROM users WHERE id = ?").run(b.user.id);
		expect(h.db.query("SELECT COUNT(*) AS n FROM mcp_overrides").get()).toEqual(
			{ n: 0 },
		);
	});
});

describe("runs", () => {
	test("each user's run gets only their own servers", async () => {
		const file = defaultFile();
		const { h, a, b } = household({ mcpConfig: file });
		await api(h, a.token, "/v1/targets/assistant/mcp", {
			method: "PUT",
			json: own,
		});
		h.model.route = () => ({
			content: null,
			toolCalls: [
				toolCall("handoff_assistant", {
					instruction: "Add butter",
					risk: "none",
					risk_reason: "x",
				}),
			],
		});
		for (const token of [a.token, b.token]) {
			await api(h, token, "/v1/notes", {
				method: "POST",
				json: {
					transcript: "Lägg till smör",
					idempotencyKey: crypto.randomUUID(),
				},
			});
			await h.pipeline.idle();
		}
		const [ra, rb] = h.runner.inputs;
		expect(ra?.user.id).toBe(a.user.id);
		expect(JSON.parse(ra?.mcpConfig as string).mcpServers).toEqual({
			grocery: own.mcpServers.grocery,
			local: { type: "stdio", command: "/usr/local/bin/notes-mcp" },
			calendar: own.mcpServers.calendar,
		});
		// B has no override: the default file as before, and nothing of A's.
		expect(rb?.user.id).toBe(b.user.id);
		expect(rb?.mcpConfig).toBeNull();
		expect(JSON.stringify(rb)).not.toContain("personal-secret");
	});

	test("an override that cannot be opened fails the run instead of dropping it", () => {
		const { h, a } = household({ box: null });
		h.db
			.query(
				"INSERT INTO mcp_overrides (user_id, target_id, config_enc, updated_at) VALUES (?, 'assistant', 'v1:xx', 0)",
			)
			.run(a.user.id);
		expect(() => effectiveMcpConfig(h.db, null, a.user.id, claude())).toThrow(
			McpConfigError,
		);
	});

	describe("argv and stdin", () => {
		const launch: Launch = {
			isolation: "accounts",
			launcher: "/usr/local/libexec/springbud-agent",
			homeRoot: "/agent-home",
			workspaceRoot: "/workspace",
			cliDir: "/opt/agent-cli",
			timeZone: "Europe/Stockholm",
		};
		const input = (userId: number, mcpConfig: string | null): HandoffInput => ({
			noteId: "n",
			createdAt: "2026-12-20T12:00:00.000Z",
			transcript: "x",
			instruction: "y",
			language: "sv",
			mode: "recent",
			conversation: { key: "k", sessionRef: null },
			user: { id: userId, name: "u", account: agentAccount(userId, launch) },
			mcpConfig,
		});
		const session = { id: "s1", resume: false };

		test("an override goes on stdin behind a placeholder, never in argv", () => {
			const t = claude("/config/mcp.json");
			const runner = new ClaudeCodeRunner(t, { launch, timeoutMs: 1000 });
			const merged = JSON.stringify(own);
			const spec = runner.spec(input(1, merged), session);
			const at = spec.args.indexOf("--mcp-config");
			expect(spec.args[at + 1]).toBe(MCP_CONFIG_ARG);
			expect(spec.args).not.toContain("/config/mcp.json");
			expect(spec.args).toContain("--strict-mcp-config");
			const cmd = commandFor(spec);
			expect(JSON.stringify(cmd.argv)).not.toContain("personal-secret");
			const [token, line, ...rest] = cmd.stdin.split("\n");
			expect(token).toBe("");
			expect(Buffer.from(line as string, "base64").toString()).toBe(merged);
			expect(rest.join("\n")).toBe(spec.stdin);
			expect(cmd.argv.slice(0, 4)).toEqual(["sudo", "-n", "-u", "sb-u1"]);

			// Another user's run of the same runner: the default file, no MCP line.
			const other = commandFor(runner.spec(input(2, null), session));
			expect(other.argv).toContain("/config/mcp.json");
			expect(other.argv).not.toContain(MCP_CONFIG_ARG);
			expect(other.argv.slice(0, 4)).toEqual(["sudo", "-n", "-u", "sb-u2"]);
			expect(other.stdin).not.toContain(line as string);
			expect(other.stdin.startsWith("\nA voice note")).toBe(true);
		});

		test("strict only when the target has a default, as before", () => {
			const runner = new ClaudeCodeRunner(claude(), {
				launch,
				timeoutMs: 1000,
			});
			const withOwn = runner.spec(input(1, JSON.stringify(own)), session);
			expect(withOwn.args).toContain(MCP_CONFIG_ARG);
			expect(withOwn.args).not.toContain("--strict-mcp-config");
			const none = runner.spec(input(1, null), session);
			expect(none.args).not.toContain("--mcp-config");
		});

		test("placeholder and config go together", () => {
			const runner = new ClaudeCodeRunner(claude(), {
				launch,
				timeoutMs: 1000,
			});
			const spec = runner.spec(input(1, null), session);
			expect(() =>
				commandFor({ ...spec, args: [...spec.args, MCP_CONFIG_ARG] }),
			).toThrow();
			expect(() => commandFor({ ...spec, mcpConfig: "{}" })).toThrow();
		});
	});
});
