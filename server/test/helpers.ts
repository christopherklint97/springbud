import type { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretBox } from "../src/apps/crypto.ts";
import type { AppGateway } from "../src/apps/gateway.ts";
import {
	createPairingCode,
	type Device,
	redeemPairingCode,
} from "../src/auth/tokens.ts";
import {
	type Env,
	loadEnv,
	type TargetConfig,
	targetSchema,
} from "../src/config.ts";
import type { AgentConnections } from "../src/connections/agents.ts";
import { openDb } from "../src/db.ts";
import { type Mailer, MemoryMailer } from "../src/email/mailer.ts";
import { createApp } from "../src/http/app.ts";
import { setLogLevel } from "../src/log.ts";
import { NoteEvents } from "../src/notes/events.ts";
import { Pipeline } from "../src/notes/pipeline.ts";
import { Notifier } from "../src/notify/index.ts";
import type {
	ChatMessage,
	ChatResult,
	ModelClient,
	ToolCall,
	TranscriptionResult,
} from "../src/router/openrouter.ts";
import {
	type HandoffInput,
	type HandoffOutput,
	launchFromEnv,
	type TargetRunner,
} from "../src/targets/runner.ts";
import { UnixAccounts } from "../src/users/accounts.ts";
import { createUser, getUser, type User } from "../src/users/store.ts";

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
		WORKSPACE_DIR: join(dir, "workspace"),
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
	/** Cost the audio chat model reports for a transcription. */
	transcribeCostUsd: number | undefined = undefined;
	/** Usage the plain transcription fallback reports. */
	fallbackUsage: { costUsd?: number; seconds?: number } = {};
	route: (
		user: string,
		ctx: { messages: ChatMessage[]; tools: string[] },
	) => ChatResult = () => ({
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
			return {
				content: this.transcript,
				toolCalls: [],
				costUsd: this.transcribeCostUsd,
			};
		}
		if (system.startsWith("Summarise"))
			return { content: "Summary.", toolCalls: [] };
		return this.route(user, { messages: opts.messages, tools });
	}

	async transcribe(): Promise<TranscriptionResult> {
		return { text: `${this.transcript} (fallback)`, ...this.fallbackUsage };
	}
}

export class FakeRunner implements TargetRunner {
	inputs: HandoffInput[] = [];
	output = "Added butter to the shopping list.";
	fail: string | null = null;
	sessionRef: string | null = "session-1";
	/** Runs during the hand-off, e.g. to call the apps proxy like a CLI would. */
	during: ((input: HandoffInput) => Promise<void>) | null = null;

	async run(input: HandoffInput): Promise<HandoffOutput> {
		this.inputs.push(input);
		if (this.during) await this.during(input);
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
	accounts: UnixAccounts;
	agents?: AgentConnections;
	apps?: AppGateway;
	/** Sent email (sign-in codes). */
	mailer: MemoryMailer;
};

export function harness(
	opts: {
		targets?: TargetConfig[];
		env?: Record<string, string>;
		agents?: AgentConnections;
		apps?: (h: { db: Database; clock: { now: number } }) => AppGateway;
		/** SECRETS_KEY for the users' own MCP servers. */
		box?: SecretBox | null;
		/** null: email sign-in off. Default: a MemoryMailer. */
		mailer?: Mailer | null;
		notifier?: Notifier;
	} = {},
): Harness {
	const env = testEnv(opts.env);
	const db = openDb(":memory:");
	const model = new FakeModel();
	const runner = new FakeRunner();
	const events = new NoteEvents();
	const clock = { now: Date.parse("2026-12-20T12:00:00Z") };
	const targets = opts.targets ?? [WEBHOOK];
	const memoryMailer = new MemoryMailer();
	const mailer = opts.mailer === undefined ? memoryMailer : opts.mailer;
	const apps = opts.apps?.({ db, clock });
	const accounts = new UnixAccounts({
		launch: launchFromEnv(env),
		helper: "/nonexistent/springbud-account",
	});
	const pipeline = new Pipeline({
		db,
		env,
		targets,
		client: model,
		runnerFor: () => runner,
		events,
		notifier: new Notifier([]),
		apps,
		box: opts.box ?? null,
		account: (id) => accounts.account(id),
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
		accounts,
		agents: opts.agents,
		apps,
		box: opts.box ?? null,
		mailer,
		notifier: opts.notifier,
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
		accounts,
		agents: opts.agents,
		apps,
		mailer: memoryMailer,
	};
}

/** User 1 (the migration's first user, an admin) or a new user with this name. */
export function user(h: { db: Database }, name?: string, admin = false): User {
	if (!name) return getUser(h.db, 1) as User;
	return createUser(h.db, name, { admin });
}

/** Pairs a device for a user (default: user 1) and returns its token. */
export function pairDevice(
	h: { db: Database },
	opts: { user?: User; name?: string } = {},
): { token: string; device: Device; user: User } {
	const u = opts.user ?? user(h);
	const { code } = createPairingCode(h.db, u.id, opts.name ?? "test", 10);
	const res = redeemPairingCode(h.db, code, undefined);
	if (!res) throw new Error("pairing failed");
	return res;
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
