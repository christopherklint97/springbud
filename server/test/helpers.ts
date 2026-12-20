import type { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Env,
	loadEnv,
	type TargetConfig,
	targetSchema,
} from "../src/config.ts";
import type { AgentConnections } from "../src/connections/agents.ts";
import { openDb } from "../src/db.ts";
import { createApp } from "../src/http/app.ts";
import { setLogLevel } from "../src/log.ts";
import { NoteEvents } from "../src/notes/events.ts";
import { Pipeline } from "../src/notes/pipeline.ts";
import { Notifier } from "../src/notify/index.ts";
import type {
	ChatResult,
	ModelClient,
	ToolCall,
} from "../src/router/openrouter.ts";
import type {
	HandoffInput,
	HandoffOutput,
	TargetRunner,
} from "../src/targets/runner.ts";

setLogLevel("error", true);

export function tempDir(prefix = "springbud-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

export function testEnv(overrides: Record<string, string> = {}): Env {
	const dir = tempDir();
	return loadEnv({
		DATA_DIR: dir,
		PUBLIC_URL: "https://springbud.example",
		OPENROUTER_API_KEY: "test-openrouter-key",
		AGENT_HOME: join(dir, "agent-home"),
		...overrides,
	});
}

export function target(raw: Record<string, unknown>): TargetConfig {
	return targetSchema.parse(raw);
}

export const WEBHOOK = target({
	id: "home",
	kind: "webhook",
	description: "Home automation: lights, heating, shopping list",
	url: "https://hooks.example/springbud",
	secretEnv: "WEBHOOK_SECRET_HOME",
});

export function toolCall(
	name: string,
	args: Record<string, unknown>,
): ToolCall {
	return {
		id: "call_1",
		type: "function",
		function: { name, arguments: JSON.stringify(args) },
	};
}

/** Scripted model: `route` decides each router call, transcription returns `transcript`. */
export class FakeModel implements ModelClient {
	calls: { model: string; system: string; user: string; tools: string[] }[] =
		[];
	transcript = "Lägg till smör på inköpslistan";
	transcribeFails = false;
	route: (user: string) => ChatResult = () => ({
		content: "It is noon.",
		toolCalls: [],
	});

	async chat(opts: Parameters<ModelClient["chat"]>[0]): Promise<ChatResult> {
		const system = String(opts.messages[0]?.content ?? "");
		const userContent = opts.messages[1]?.content;
		const user = typeof userContent === "string" ? userContent : "[audio]";
		const tools = (opts.tools ?? []).map((t) => t.function.name);
		this.calls.push({ model: opts.model, system, user, tools });
		if (user === "[audio]") {
			if (this.transcribeFails) throw new Error("audio model down");
			return { content: this.transcript, toolCalls: [] };
		}
		if (system.startsWith("Summarise"))
			return { content: "Summary.", toolCalls: [] };
		return this.route(user);
	}

	async transcribe(): Promise<string> {
		return `${this.transcript} (fallback)`;
	}
}

export class FakeRunner implements TargetRunner {
	inputs: HandoffInput[] = [];
	output = "Added butter to the shopping list.";
	fail: string | null = null;
	sessionRef: string | null = "session-1";

	async run(input: HandoffInput): Promise<HandoffOutput> {
		this.inputs.push(input);
		if (this.fail) throw new Error(this.fail);
		return { output: this.output, sessionRef: this.sessionRef };
	}
}

export type Harness = {
	db: Database;
	env: Env;
	model: FakeModel;
	runner: FakeRunner;
	pipeline: Pipeline;
	events: NoteEvents;
	app: ReturnType<typeof createApp>;
	clock: { now: number };
	agents?: AgentConnections;
};

export function harness(
	opts: {
		targets?: TargetConfig[];
		env?: Record<string, string>;
		agents?: AgentConnections;
	} = {},
): Harness {
	const env = testEnv(opts.env);
	const db = openDb(":memory:");
	const model = new FakeModel();
	const runner = new FakeRunner();
	const events = new NoteEvents();
	const clock = { now: Date.parse("2026-12-20T12:00:00Z") };
	const targets = opts.targets ?? [WEBHOOK];
	const pipeline = new Pipeline({
		db,
		env,
		targets,
		client: model,
		runnerFor: () => runner,
		events,
		notifier: new Notifier([]),
		now: () => clock.now,
	});
	const app = createApp({
		db,
		env,
		targets,
		pipeline,
		events,
		webDir: join(env.DATA_DIR, "no-web"),
		version: "test",
		agents: opts.agents,
		now: () => clock.now,
	});
	return {
		db,
		env,
		model,
		runner,
		pipeline,
		events,
		app,
		clock,
		agents: opts.agents,
	};
}

/** A minimal MP4/M4A header: enough for the server's format check. */
export function fakeM4a(size = 2000): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(size);
	bytes.set([0, 0, 0, 0x20], 0);
	bytes.set(new TextEncoder().encode("ftypM4A "), 4);
	return bytes;
}

export function req(
	path: string,
	init: RequestInit & { token?: string; ip?: string } = {},
): Request {
	const headers = new Headers(init.headers);
	if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
	return new Request(`http://localhost${path}`, { ...init, headers });
}
