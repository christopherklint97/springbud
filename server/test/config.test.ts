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
		expect(d).toEqual({ kind: "reply", text: "Klockan är 13:00." });
		expect(model.calls[0]?.system).toContain("13:00");
		expect(model.calls[0]?.system).toContain("Europe/Stockholm");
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
