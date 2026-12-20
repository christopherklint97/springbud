import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { loadEnv, loadTargets } from "./config.ts";
import { AgentConnections } from "./connections/agents.ts";
import { openDb } from "./db.ts";
import { createApp } from "./http/app.ts";
import { log } from "./log.ts";
import { ensureAudioDir } from "./notes/audio.ts";
import { NoteEvents } from "./notes/events.ts";
import { Pipeline, sweepAudio } from "./notes/pipeline.ts";
import { Notifier } from "./notify/index.ts";
import { OpenRouterClient } from "./router/openrouter.ts";
import { createRunner } from "./targets/index.ts";

const env = loadEnv();
const targets = loadTargets(env.TARGETS_FILE);
const db = openDb(env.dbPath);
ensureAudioDir(env.audioDir);

const events = new NoteEvents();
const client = new OpenRouterClient(env);
const runners = new Map(targets.map((t) => [t.id, createRunner(t, env)]));
const pipeline = new Pipeline({
	db,
	env,
	targets,
	client,
	runnerFor: (t) => runners.get(t.id) ?? createRunner(t, env),
	events,
	notifier: Notifier.fromEnv(env),
});

const version =
	process.env.SPRINGBUD_VERSION ||
	(pkg as { version?: string }).version ||
	"dev";
const agents = new AgentConnections({
	bins: {
		claude: Bun.which("claude") ?? "claude",
		codex: Bun.which("codex") ?? "codex",
	},
	agentHome: env.AGENT_HOME,
	timeZone: env.TIMEZONE,
	runAs: env.AGENT_USER || undefined,
});
const app = createApp({
	db,
	env,
	targets,
	pipeline,
	events,
	webDir: join(import.meta.dir, "..", "dist", "web"),
	version,
	agents,
});

const server = Bun.serve({
	hostname: env.HOST,
	port: env.PORT,
	maxRequestBodySize: env.MAX_AUDIO_BYTES + 1024 * 1024,
	idleTimeout: 60,
	fetch: (req, srv) => app.fetch(req, srv),
});

pipeline.start();
const sweep = () => {
	try {
		const n = sweepAudio(db, env);
		if (n) log.info("audio retention", { deleted: n });
	} catch (err) {
		log.error("audio retention failed", { error: (err as Error).message });
	}
};
sweep();
setInterval(sweep, 60 * 60_000).unref();

log.info("springbud started", {
	url: `http://${server.hostname}:${server.port}`,
	version,
	targets: targets.map((t) => `${t.id}:${t.kind}`),
	openrouter: Boolean(env.OPENROUTER_API_KEY),
	ntfy: Boolean(env.NTFY_URL),
});
if (!env.OPENROUTER_API_KEY)
	log.warn(
		"OPENROUTER_API_KEY is not set: transcription and routing will fail",
	);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
	process.on(sig, () => {
		log.info("shutting down", { signal: sig });
		pipeline.stop();
		agents.stopAll();
		server.stop();
		db.close();
		process.exit(0);
	});
}
