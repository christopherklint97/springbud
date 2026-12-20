import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { SecretBox } from "./apps/crypto.ts";
import { AppGateway } from "./apps/gateway.ts";
import { createProxy } from "./apps/proxy.ts";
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
const proxyHost = "127.0.0.1";
const apps = new AppGateway({
	db,
	box: SecretBox.fromEnv(env.SECRETS_KEY),
	publicUrl: env.PUBLIC_URL,
	targets: targets.filter((t) => t.kind !== "webhook").map((t) => t.id),
	proxyUrl: `http://${proxyHost}:${env.APPS_PROXY_PORT}/mcp`,
	source: process.env,
	allowHttp: env.APPS_ALLOW_HTTP,
});
const pipeline = new Pipeline({
	db,
	env,
	targets,
	client,
	runnerFor: (t) => runners.get(t.id) ?? createRunner(t, env),
	events,
	notifier: Notifier.fromEnv(env),
	apps,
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
	apps,
});

const server = Bun.serve({
	hostname: env.HOST,
	port: env.PORT,
	maxRequestBodySize: env.MAX_AUDIO_BYTES + 1024 * 1024,
	idleTimeout: 60,
	fetch: (req, srv) => app.fetch(req, srv),
});

// The agent CLIs' endpoint for connected apps: loopback only, on its own port.
function startProxy() {
	if (!apps.enabled) return null;
	try {
		return Bun.serve({
			hostname: proxyHost,
			port: env.APPS_PROXY_PORT,
			idleTimeout: 120,
			fetch: createProxy(apps).fetch,
		});
	} catch (err) {
		// A busy port must not take the server down: the router still uses the apps, and agent
		// runs go without them until APPS_PROXY_PORT is changed.
		apps.proxyUp = false;
		log.error("apps proxy could not start; agents get no app tools", {
			port: env.APPS_PROXY_PORT,
			error: (err as Error).message,
		});
		return null;
	}
}
const proxy = startProxy();
if (!apps.enabled)
	log.info("connected apps off: set SECRETS_KEY to turn them on");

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
	apps: apps.enabled,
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
		proxy?.stop();
		db.close();
		process.exit(0);
	});
}
