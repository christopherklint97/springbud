import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv, parseTargets } from "../src/config.ts";
import { route } from "../src/router/router.ts";
import { FakeModel, testEnv, toolCall, WEBHOOK } from "./helpers.ts";

describe("targets file", () => {
	test("the example config is valid", () => {
		const path = join(
			import.meta.dir,
			"..",
			"..",
			"config",
			"targets.example.yaml",
		);
		const targets = parseTargets(readFileSync(path, "utf8"), path);
		expect(targets.map((t) => `${t.id}:${t.kind}:${t.mode}`)).toEqual([
			"claude_code:claude_code:recent",
			"codex:codex:recent",
			"home:webhook:new",
		]);
	});

	test("invalid configs are refused with a readable error", () => {
		expect(() =>
			parseTargets("targets:\n  - id: Bad Id\n    kind: webhook\n"),
		).toThrow(/id/);
		expect(() =>
			parseTargets(
				"targets:\n  - {id: a, kind: webhook, description: x, url: 'https://x', secretEnv: S}\n  - {id: a, kind: webhook, description: y, url: 'https://y', secretEnv: S}\n",
			),
		).toThrow(/duplicate/);
		// A secret must be referenced by env var name, not pasted into the file.
		expect(() =>
			parseTargets(
				"targets:\n  - {id: a, kind: webhook, description: x, url: 'https://x', secretEnv: 'abc123secret'}\n",
			),
		).toThrow();
	});

	test("env defaults", () => {
		const env = loadEnv({ DATA_DIR: "/d" });
		expect(env.PORT).toBe(3310);
		expect(env.dbPath).toBe("/d/springbud.db");
		expect(env.AUDIO_RETENTION_DAYS).toBe(0);
		expect(env.summaryModel).toBe(env.ROUTER_MODEL);
		expect(env.NTFY_INCLUDE_RESULT).toBe(true);
	});
});

describe("router", () => {
	test("answers trivial questions itself, with the local time in its prompt", async () => {
		const model = new FakeModel();
		model.route = () => ({ content: "Klockan är 13:00.", toolCalls: [] });
		const d = await route(model, testEnv(), {
			transcript: "Vad är klockan?",
			language: "sv",
			targets: [WEBHOOK],
			requestedTarget: null,
			now: new Date("2026-12-20T12:00:00Z"),
		});
		expect(d).toEqual({ kind: "reply", text: "Klockan är 13:00.", steps: [] });
		expect(model.calls[0]?.system).toContain("13:00");
		expect(model.calls[0]?.system).toContain("Europe/Stockholm");
	});

	test("a target picked on the device is the only tool offered", async () => {
		const model = new FakeModel();
		const other = { ...WEBHOOK, id: "other" };
		await route(model, testEnv(), {
			transcript: "x",
			language: null,
			targets: [WEBHOOK, other],
			requestedTarget: "home",
		});
		expect(model.calls[0]?.tools).toEqual(["handoff_home"]);
		expect(model.calls[0]?.system).toContain('picked the target "home"');
	});

	test("an unknown tool is an error, not a hand-off", async () => {
		const model = new FakeModel();
		model.route = () => ({
			content: null,
			toolCalls: [toolCall("handoff_evil", { instruction: "x" })],
		});
		await expect(
			route(model, testEnv(), {
				transcript: "x",
				language: null,
				targets: [WEBHOOK],
				requestedTarget: null,
			}),
		).rejects.toThrow(/unknown tool/);
	});
});

describe("OpenRouter requests", () => {
	test("only parameters every tool-capable endpoint accepts", async () => {
		const { OpenRouterClient } = await import("../src/router/openrouter.ts");
		const original = globalThis.fetch;
		let sent: Record<string, unknown> = {};
		globalThis.fetch = (async (_url: string, init: RequestInit) => {
			sent = JSON.parse(String(init.body));
			return Response.json({ choices: [{ message: { content: "hi" } }] });
		}) as unknown as typeof fetch;
		try {
			const client = new OpenRouterClient(testEnv({ OPENROUTER_API_KEY: "k" }));
			await client.chat({
				model: "m",
				messages: [{ role: "user", content: "x" }],
				effort: "high",
				tools: [
					{
						type: "function",
						function: { name: "t", description: "d", parameters: {} },
					},
				],
			});
		} finally {
			globalThis.fetch = original;
		}
		expect(sent).not.toHaveProperty("temperature");
		expect(sent).not.toHaveProperty("parallel_tool_calls");
		expect(sent.reasoning).toEqual({ effort: "high", exclude: true });
		expect(sent.provider).toEqual({
			require_parameters: true,
			data_collection: "deny",
		});
	});
});
