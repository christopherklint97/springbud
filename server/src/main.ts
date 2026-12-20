import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { SecretBox } from "./apps/crypto.ts";
import { AppGateway } from "./apps/gateway.ts";
import { createProxy } from "./apps/proxy.ts";
import { loadEnv, loadTargets } from "./config.ts";
import { AgentConnections } from "./connections/agents.ts";
import { openDb } from "./db.ts";
import { mailerFromEnv } from "./email/mailer.ts";
import { createApp } from "./http/app.ts";
import { log } from "./log.ts";
import { ensureAudioDir } from "./notes/audio.ts";
import { NoteEvents } from "./notes/events.ts";
import { Pipeline, sweepAudio } from "./notes/pipeline.ts";
import { Notifier } from "./notify/index.ts";
import { OpenRouterClient } from "./router/openrouter.ts";
import { createRunner } from "./targets/index.ts";
import { launchFromEnv } from "./targets/runner.ts";
import { UnixAccounts } from "./users/accounts.ts";
import { restrictAgentEgress } from "./users/egress.ts";
import { adoptEnvNtfyUrl, listUsers } from "./users/store.ts";

const env = loadEnv();
const targets = loadTargets(env.TARGETS_FILE);
const db = openDb(env.dbPath);
ensureAudioDir(env.audioDir);

// NTFY_URL becomes the first user's own setting (once; README, Household).
if (adoptEnvNtfyUrl(db, env.NTFY_URL))
	log.info("NTFY_URL copied to the first user's settings");

// Each user's agent account (Unix account, home, workspace), from the uids in the database.
const launch = launchFromEnv(env);
const accounts = new UnixAccounts({ launch, helper: env.AGENT_ACCOUNT_HELPER });
if (!accounts.isolated)
	log.warn(
		"AGENT_ISOLATION=none: agent CLIs run as the server's user, without per-user isolation (development only)",
	);
// The agents' network limit comes first: without it no agent may run, so the server stops.
if (accounts.isolated && env.AGENT_EGRESS === "restricted") {
	try {
		await restrictAgentEgress({
			helper: env.AGENT_EGRESS_HELPER,
			appsProxyPort: env.APPS_PROXY_PORT,
		});
	} catch (err) {
		log.error(
			"stopping: set AGENT_EGRESS=open to run agents without the network limit (not recommended)",
			{ error: (err as Error).message },
		);
		process.exit(1);
	}
} else if (accounts.isolated)
	log.warn(
		"AGENT_EGRESS=open: agents can reach the host's loopback services and the local network",
	);
try {
	await accounts.sync(listUsers(db));
} catch (err) {
	// Without the accounts no CLI can run; notes, history and apps still work.
	log.error("could not set up the agent accounts", {
		error: (err as Error).message,
	});
}

const events = new NoteEvents();
const client = new OpenRouterClient(env);
const runners = new Map(
	targets.map((t) => [t.id, createRunner(t, env, process.env, launch)]),
);
const proxyHost = "127.0.0.1";
const box = SecretBox.fromEnv(env.SECRETS_KEY);
const apps = new AppGateway({
	db,
	box,
	publicUrl: env.PUBLIC_URL,
	targets: targets.filter((t) => t.kind !== "webhook").map((t) => t.id),
	proxyUrl: `http://${proxyHost}:${env.APPS_PROXY_PORT}/mcp`,
	source: process.env,
	allowHttp: env.APPS_ALLOW_HTTP,
	appReturnUrl: env.APP_RETURN_URL,
});
apps.resealLegacy();
const notifier = Notifier.fromEnv(env);
const mailer = mailerFromEnv(env);
const pipeline = new Pipeline({
	db,
	env,
	targets,
	client,
	runnerFor: (t) =>
		runners.get(t.id) ?? createRunner(t, env, process.env, launch),
	events,
	notifier,
	apps,
	box,
	account: (id) => accounts.account(id),
});

const version =
	process.env.SPRINGBUD_VERSION ||
	(pkg as { version?: string }).version ||
	"dev";
const agents = new AgentConnections({ launch });
const app = createApp({
	db,
	env,
	targets,
	pipeline,
	events,
	webDir: join(import.meta.dir, "..", "dist", "web"),
	version,
	accounts,
	agents,
	apps,
	box,
	mailer,
	notifier,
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
	emailSignIn: mailer?.name ?? "off",
	isolation: env.AGENT_ISOLATION,
	egress: accounts.isolated ? env.AGENT_EGRESS : "n/a",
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
