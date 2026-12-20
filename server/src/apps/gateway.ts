// Connected apps: remote MCP servers each user signs in to once, as themselves. The gateway holds
// their (encrypted) tokens, lists their tools, enforces the per-app, per-consumer tool allowlists
// and the approval rule, and calls tools for the router and for agent runs (through the local
// proxy). Agents never see an app's token.
//
// Everything is per user: apps are keyed by (user_id, id), every query here filters on the user,
// tokens are sealed bound to the user, an agent run's proxy token reaches only its own user's
// apps, and an OAuth sign-in is bound to the user, device and browser that started it.
import type { Database } from "bun:sqlite";
import { sha256 } from "../auth/tokens.ts";
import { log } from "../log.ts";
import { backstopRisk } from "../router/risk.ts";
import type { SecretBox } from "./crypto.ts";
import {
	McpClient,
	McpHttpError,
	type ToolInfo,
	type ToolResult,
} from "./mcp-client.ts";
import {
	type AuthServerMetadata,
	assertPkce,
	authorizeUrl,
	type ClientInfo,
	discover,
	exchangeCode,
	type FetchLike,
	OAuthError,
	pkce,
	randomState,
	refreshTokens,
	registerClient,
	type Tokens,
} from "./oauth.ts";
import { clientEnvNames, PRESETS, presetById } from "./presets.ts";

export const ROUTER_CONSUMER = "router";
export type AppAuth = "oauth" | "bearer" | "none";
export type AppStatus = "pending" | "connected" | "needs_auth" | "error";

type AppRow = {
	user_id: number;
	id: string;
	name: string;
	preset: string | null;
	url: string;
	auth: AppAuth;
	status: AppStatus;
	error: string | null;
	scopes: string | null;
	auth_meta: string | null;
	client_enc: string | null;
	tokens_enc: string | null;
	tools: string | null;
	tools_at: number | null;
	created_at: number;
	updated_at: number;
	connected_at: number | null;
	last_used_at: number | null;
	/** 1: sealed with the single-user context (before users); 2: bound to the user. */
	aad: number;
};

type AuthMeta = {
	resource: string;
	authServer: AuthServerMetadata;
	scope: string | null;
	extraParams?: Record<string, string>;
};

/** An app tool call: what runs, or what waits for the user's approval. */
export type PendingCall = {
	app: string;
	tool: string;
	args: Record<string, unknown>;
	reason: string;
};

export type ToolView = {
	name: string;
	title: string | null;
	description: string | null;
	readOnly: boolean;
	/** Calls wait for the user's approval. */
	approval: boolean;
};

export type AppView = {
	id: string;
	name: string;
	preset: string | null;
	url: string;
	auth: AppAuth;
	status: AppStatus;
	error: string | null;
	scopes: string[];
	connectedAt: string | null;
	lastUsedAt: string | null;
	toolsAt: string | null;
	tools: ToolView[];
	/** consumer ("router" or a target id) → allowed tool names, or "*" for all. */
	permissions: Record<string, string[] | "*">;
};

export type PresetView = {
	id: string;
	name: string;
	url: string;
	description: string;
	acceptsToken: boolean;
	/** Ready to connect: no pre-registered client is needed, or it is configured. */
	ready: boolean;
	clientHelp: string | null;
	clientEnv: string | null;
	added: boolean;
};

export type RouterTool = {
	/** Name the model sees. */
	name: string;
	appId: string;
	appName: string;
	tool: ToolInfo;
};

export type GatewayOptions = {
	db: Database;
	box: SecretBox | null;
	publicUrl: string;
	/** Consumers besides the router: ids of the CLI targets (claude_code, codex). */
	targets: string[];
	/** Where the local proxy listens, for the CLIs' MCP config. */
	proxyUrl: string;
	/** Environment with pre-registered OAuth clients (OAUTH_CLIENT_ID_<APP>). */
	source?: Record<string, string | undefined>;
	fetch?: FetchLike;
	allowHttp?: boolean;
	now?: () => number;
};

export class AppError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

const FLOW_TTL_MS = 10 * 60_000;
const MAX_ROUTER_TOOLS = 64;
const MAX_BLOCKED_PER_RUN = 5;
const MAX_CALLS_PER_RUN = 100;
const TOOLS_STALE_MS = 6 * 60 * 60_000;

/** Whether a tool call needs the user's approval, from the tool's own hints. */
export function toolGate(t: ToolInfo): "destructive" | "unknown" | null {
	const a = t.annotations ?? {};
	if (a.readOnlyHint === true) return null;
	if (a.destructiveHint === true) return "destructive";
	if (a.destructiveHint === false) return null;
	// A write tool that does not say: the MCP default for destructiveHint is true.
	return "unknown";
}

/** A tool name a model or CLI accepts: [A-Za-z0-9_-], at most `max` characters, unique. */
export function exposedName(
	prefix: string,
	appId: string,
	tool: string,
	max: number,
): string {
	const base = `${prefix}${appId}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_");
	if (base.length <= max) return base;
	return `${base.slice(0, max - 7)}_${sha256(`${appId}/${tool}`).slice(0, 6)}`;
}

function slug(text: string): string {
	const s = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.replace(/^[^a-z]+/, "");
	return (s || "app").slice(0, 24);
}

type Run = {
	userId: number;
	noteId: string;
	targetId: string;
	transcript: string;
	expiresAt: number;
	blocked: PendingCall[];
	calls: number;
};

export type RunHandle = {
	token: string;
	url: string;
	/** Ends the run's access; returns the calls that wait for approval. */
	close: () => PendingCall[];
};

/** Who starts a sign-in: the callback only completes in the same browser, for the same user. */
export type FlowBinding = { deviceId: string };

/** A cookie the browser that started a sign-in must send back to the callback. */
export type FlowCookie = { name: string; value: string; maxAgeSeconds: number };

export type ConnectResult = {
	app: AppView;
	authorizeUrl: string | null;
	cookie?: FlowCookie;
};

/** The cookie name of one sign-in: from its state, so parallel sign-ins do not clash. */
export function flowCookieName(state: string): string {
	return `sb_oauth_${sha256(state).slice(0, 16)}`;
}

export class AppGateway {
	private readonly now: () => number;
	private readonly clients = new Map<string, McpClient>();
	private readonly refreshing = new Map<string, Promise<Tokens>>();
	private readonly runs = new Map<string, Run>();
	/** False when the local proxy could not start: agent runs then get no app tools. */
	proxyUp = true;

	constructor(private readonly o: GatewayOptions) {
		this.now = o.now ?? Date.now;
	}

	get enabled(): boolean {
		return this.o.box !== null;
	}

	get redirectUri(): string {
		return `${this.o.publicUrl}/oauth/callback`;
	}

	consumers(): string[] {
		return [ROUTER_CONSUMER, ...this.o.targets];
	}

	/** One user's apps. Every method of the result reads and writes only that user's rows. */
	forUser(userId: number): UserApps {
		return new UserApps(this, userId);
	}

	private box(): SecretBox {
		if (!this.o.box)
			throw new AppError(
				"Connected apps need SECRETS_KEY in the server's environment.",
				503,
			);
		return this.o.box;
	}

	private http() {
		return { fetch: this.o.fetch, allowHttp: this.o.allowHttp };
	}

	/** Cache key of a user's app (MCP clients, refreshes). */
	private ck(uid: number, id: string): string {
		return `${uid}/${id}`;
	}

	/** Associated data of a sealed field: bound to the user, the app and the field. */
	private aad(row: AppRow, field: "tokens" | "client"): string {
		return row.aad === 1
			? `app:${row.id}:${field}`
			: `app:${row.user_id}:${row.id}:${field}`;
	}

	// --- storage (every query filters on user_id) -----------------------------------------

	/** @internal */
	row(uid: number, id: string): AppRow | null {
		return this.o.db
			.query("SELECT * FROM apps WHERE user_id = ? AND id = ?")
			.get(uid, id) as AppRow | null;
	}

	/** @internal */
	rows(uid: number): AppRow[] {
		return this.o.db
			.query("SELECT * FROM apps WHERE user_id = ? ORDER BY created_at")
			.all(uid) as AppRow[];
	}

	private patch(uid: number, id: string, patch: Partial<AppRow>): void {
		const cols = Object.keys(patch) as (keyof AppRow)[];
		const all = [...cols, "updated_at" as const];
		this.o.db
			.query(
				`UPDATE apps SET ${all.map((c) => `${c} = ?`).join(", ")} WHERE user_id = ? AND id = ?`,
			)
			.run(
				...(cols.map((c) => patch[c] ?? null) as (string | number | null)[]),
				this.now(),
				uid,
				id,
			);
	}

	private tools(row: AppRow): ToolInfo[] {
		try {
			return row.tools ? (JSON.parse(row.tools) as ToolInfo[]) : [];
		} catch {
			return [];
		}
	}

	private tokens(row: AppRow): Tokens | null {
		if (!row.tokens_enc) return null;
		return this.box().openJson<Tokens>(row.tokens_enc, this.aad(row, "tokens"));
	}

	private saveTokens(uid: number, id: string, t: Tokens): void {
		const row = this.row(uid, id);
		if (!row) return;
		this.patch(uid, id, {
			tokens_enc: this.box().sealJson(t, this.aad(row, "tokens")),
			...(t.scope ? { scopes: t.scope } : {}),
		});
	}

	private client(row: AppRow): ClientInfo | null {
		const env = this.envClient(row.id);
		if (env) return env;
		if (!row.client_enc) return null;
		return this.box().openJson<ClientInfo>(
			row.client_enc,
			this.aad(row, "client"),
		);
	}

	private envClient(appId: string): ClientInfo | null {
		const names = clientEnvNames(appId);
		const id = this.o.source?.[names.id]?.trim();
		if (!id) return null;
		const secret = this.o.source?.[names.secret]?.trim();
		return {
			client_id: id,
			...(secret ? { client_secret: secret } : {}),
			source: "env",
		};
	}

	/**
	 * Re-seals tokens stored before users existed (aad = 1) so they are bound to their user too.
	 * Runs on start; rows that do not open with this key are left alone. Returns how many moved.
	 */
	resealLegacy(): number {
		if (!this.enabled) return 0;
		const rows = this.o.db
			.query("SELECT * FROM apps WHERE aad = 1")
			.all() as AppRow[];
		let n = 0;
		for (const row of rows) {
			try {
				const fresh = { ...row, aad: 2 };
				const tokens = row.tokens_enc
					? this.box().seal(
							this.box().open(row.tokens_enc, this.aad(row, "tokens")),
							this.aad(fresh, "tokens"),
						)
					: null;
				const client = row.client_enc
					? this.box().seal(
							this.box().open(row.client_enc, this.aad(row, "client")),
							this.aad(fresh, "client"),
						)
					: null;
				this.o.db
					.query(
						"UPDATE apps SET tokens_enc = ?, client_enc = ?, aad = 2 WHERE user_id = ? AND id = ? AND aad = 1",
					)
					.run(tokens, client, row.user_id, row.id);
				n++;
			} catch {
				log.warn("could not re-seal an app's tokens", {
					app: row.id,
					user: row.user_id,
				});
			}
		}
		if (n) log.info("app tokens bound to their users", { apps: n });
		return n;
	}

	/** @internal */
	permissions(uid: number, appId: string): Record<string, string[] | "*"> {
		const rows = this.o.db
			.query(
				"SELECT consumer, tools FROM app_permissions WHERE user_id = ? AND app_id = ?",
			)
			.all(uid, appId) as { consumer: string; tools: string }[];
		const out: Record<string, string[] | "*"> = {};
		for (const r of rows) {
			const list = JSON.parse(r.tools) as string[];
			out[r.consumer] = list.includes("*") ? "*" : list;
		}
		return out;
	}

	/** @internal */
	setPermission(
		uid: number,
		appId: string,
		consumer: string,
		tools: string[] | "*",
	): AppView {
		const row = this.row(uid, appId);
		if (!row) throw new AppError("No such app.", 404);
		if (!this.consumers().includes(consumer))
			throw new AppError("No such router or target.", 404);
		const known = new Set(this.tools(row).map((t) => t.name));
		const list =
			tools === "*" ? ["*"] : [...new Set(tools)].filter((t) => known.has(t));
		this.o.db
			.query(
				"INSERT INTO app_permissions (user_id, app_id, consumer, tools) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, app_id, consumer) DO UPDATE SET tools = excluded.tools",
			)
			.run(uid, appId, consumer, JSON.stringify(list));
		return this.view(this.row(uid, appId) as AppRow);
	}

	/** The tools of an app a consumer may use. */
	private allowed(row: AppRow, consumer: string): ToolInfo[] {
		const perm = this.permissions(row.user_id, row.id)[consumer];
		const tools = this.tools(row);
		if (!perm) return [];
		if (perm === "*") return tools;
		const set = new Set(perm);
		return tools.filter((t) => set.has(t.name));
	}

	// --- views ----------------------------------------------------------------------------

	/** @internal */
	view(row: AppRow): AppView {
		const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
		return {
			id: row.id,
			name: row.name,
			preset: row.preset,
			url: row.url,
			auth: row.auth,
			status: row.status,
			error: row.error,
			scopes: row.scopes ? row.scopes.split(/[\s,]+/).filter(Boolean) : [],
			connectedAt: iso(row.connected_at),
			lastUsedAt: iso(row.last_used_at),
			toolsAt: iso(row.tools_at),
			tools: this.tools(row).map((t) => ({
				name: t.name,
				title: t.title ?? t.annotations?.title ?? null,
				description: t.description ? t.description.slice(0, 300) : null,
				readOnly: t.annotations?.readOnlyHint === true,
				approval: toolGate(t) !== null,
			})),
			permissions: this.permissions(row.user_id, row.id),
		};
	}

	/** @internal */
	presets(uid: number): PresetView[] {
		const added = new Set(this.rows(uid).map((r) => r.preset));
		return PRESETS.map((p) => ({
			id: p.id,
			name: p.name,
			url: p.url,
			description: p.description,
			acceptsToken: p.acceptsToken === true || p.auth === "bearer",
			ready: !p.needsClient || this.envClient(p.id) !== null,
			clientHelp: p.needsClient ? (p.clientHelp ?? null) : null,
			clientEnv: p.needsClient ? clientEnvNames(p.id).id : null,
			added: added.has(p.id),
		}));
	}

	// --- connecting -----------------------------------------------------------------------

	/** @internal */
	async add(
		uid: number,
		input: { preset?: string; url?: string; name?: string; token?: string },
		binding: FlowBinding,
	): Promise<ConnectResult> {
		this.box();
		const preset = input.preset ? presetById(input.preset) : undefined;
		if (input.preset && !preset) throw new AppError("No such preset.");
		const url = (preset?.url ?? input.url ?? "").trim();
		if (!url) throw new AppError("Give a preset or the server's URL.");
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new AppError("That is not a valid URL.");
		}
		if (
			parsed.protocol !== "https:" &&
			!(this.o.allowHttp && parsed.protocol === "http:")
		)
			throw new AppError("The server's URL must start with https://.");
		if (parsed.username || parsed.password)
			throw new AppError("Put no credentials in the URL.");
		const name = (preset?.name ?? input.name?.trim() ?? parsed.hostname).slice(
			0,
			60,
		);
		let id =
			preset?.id ??
			slug(input.name?.trim() || parsed.hostname.replace(/^mcp\./, ""));
		if (this.row(uid, id)) {
			if (preset)
				throw new AppError(
					`${name} is already added. Reconnect it instead.`,
					409,
				);
			let n = 2;
			while (this.row(uid, `${id.slice(0, 21)}_${n}`)) n++;
			id = `${id.slice(0, 21)}_${n}`;
		}
		const t = this.now();
		this.o.db
			.query(
				"INSERT INTO apps (user_id, id, name, preset, url, auth, status, created_at, updated_at, aad) VALUES (?, ?, ?, ?, ?, 'oauth', 'pending', ?, ?, 2)",
			)
			.run(uid, id, name, preset?.id ?? null, parsed.toString(), t, t);
		log.info("app added", { app: id, preset: preset?.id ?? null, user: uid });
		return this.connect(uid, id, input.token, binding);
	}

	/** @internal (Re)connects an app: with a pasted token, or by starting the OAuth flow. */
	async connect(
		uid: number,
		id: string,
		token: string | undefined,
		binding: FlowBinding,
	): Promise<ConnectResult> {
		const row = this.row(uid, id);
		if (!row) throw new AppError("No such app.", 404);
		const preset = presetById(row.preset);
		this.clients.delete(this.ck(uid, id));
		const pasted = token?.trim();
		if (pasted) {
			if (pasted.length > 4096 || /\s/.test(pasted))
				throw new AppError("That does not look like a token.");
			this.patch(uid, id, {
				auth: "bearer",
				client_enc: null,
				auth_meta: null,
			});
			this.saveTokens(uid, id, { access_token: pasted, token_type: "Bearer" });
			return { app: await this.finishConnect(uid, id), authorizeUrl: null };
		}
		let found: Awaited<ReturnType<typeof discover>>;
		try {
			found = await discover(row.url, this.http());
		} catch (err) {
			return this.failConnect(uid, id, err);
		}
		if (!found.requiresAuth) {
			this.patch(uid, id, { auth: "none", tokens_enc: null, client_enc: null });
			return { app: await this.finishConnect(uid, id), authorizeUrl: null };
		}
		try {
			const meta = {
				...(found.authServer ?? {}),
				...(preset?.authServer ?? {}),
			} as AuthServerMetadata;
			if (!meta.authorization_endpoint || !meta.token_endpoint)
				throw new OAuthError("the server publishes no authorization metadata");
			assertPkce(meta, preset?.pkceVouched);
			let client = this.envClient(id);
			if (!client) {
				const stored = row.client_enc ? this.client(row) : null;
				const sameServer =
					row.auth_meta &&
					(JSON.parse(row.auth_meta) as AuthMeta).authServer
						.registration_endpoint === meta.registration_endpoint;
				client =
					stored && stored.source === "dcr" && sameServer ? stored : null;
			}
			if (!client) {
				if (!meta.registration_endpoint) {
					const env = clientEnvNames(id);
					throw new OAuthError(
						`${row.name} needs a registered OAuth client: set ${env.id} and ${env.secret} in the server's environment${preset?.acceptsToken ? ", or paste a token" : ""}.`,
					);
				}
				client = await registerClient(meta, this.redirectUri, this.http());
				this.patch(uid, id, {
					client_enc: this.box().sealJson(
						client,
						this.aad(this.row(uid, id) as AppRow, "client"),
					),
				});
			}
			const authMeta: AuthMeta = {
				resource: found.resource,
				authServer: meta,
				scope: preset?.scopes?.join(" ") ?? found.scope,
				...(preset?.extraAuthParams
					? { extraParams: preset.extraAuthParams }
					: {}),
			};
			const state = randomState();
			const { verifier, challenge } = pkce();
			// The browser that starts the sign-in gets a cookie; the callback must bring it back.
			const browser = randomState();
			const t = this.now();
			this.o.db
				.query(
					"DELETE FROM oauth_flows WHERE (user_id = ? AND app_id = ?) OR expires_at < ?",
				)
				.run(uid, id, t);
			this.o.db
				.query(
					"INSERT INTO oauth_flows (state_hash, user_id, app_id, device_id, browser_hash, verifier_enc, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					sha256(state),
					uid,
					id,
					binding.deviceId,
					sha256(browser),
					this.box().seal(verifier, `flow:${sha256(state)}`),
					t,
					t + FLOW_TTL_MS,
				);
			this.patch(uid, id, {
				auth: "oauth",
				auth_meta: JSON.stringify(authMeta),
				status: row.status === "connected" ? "connected" : "pending",
				error: null,
			});
			const url = authorizeUrl({
				meta,
				client,
				redirectUri: this.redirectUri,
				state,
				challenge,
				resource: authMeta.resource,
				scope: authMeta.scope,
				extraParams: authMeta.extraParams,
				allowHttp: this.o.allowHttp,
			});
			return {
				app: this.view(this.row(uid, id) as AppRow),
				authorizeUrl: url,
				cookie: {
					name: flowCookieName(state),
					value: browser,
					maxAgeSeconds: FLOW_TTL_MS / 1000,
				},
			};
		} catch (err) {
			return this.failConnect(uid, id, err);
		}
	}

	private failConnect(uid: number, id: string, err: unknown): never {
		const message =
			err instanceof OAuthError || err instanceof AppError
				? err.message
				: "Could not reach the app.";
		// A working connection stays usable when a reconnect attempt fails.
		const keep = this.row(uid, id)?.status === "connected";
		this.patch(uid, id, {
			...(keep ? {} : { status: "error" as const }),
			error: message.slice(0, 300),
		});
		log.warn("app connect failed", { app: id, user: uid });
		throw new AppError(message, 502);
	}

	/**
	 * The OAuth callback: exchanges the code (PKCE) and finishes connecting. The flow must still
	 * be pending, its browser cookie must match, and the device that started it must still be an
	 * active device of the same user; otherwise nothing is stored.
	 */
	async completeOAuth(
		state: string,
		code: string,
		browser: string | null,
	): Promise<AppView & { userId: number }> {
		const hash = sha256(state);
		const flow = this.o.db
			.query("SELECT * FROM oauth_flows WHERE state_hash = ?")
			.get(hash) as {
			user_id: number;
			app_id: string;
			device_id: string;
			browser_hash: string;
			verifier_enc: string;
			expires_at: number;
		} | null;
		// Single use: the flow is gone whatever happens next.
		this.o.db.query("DELETE FROM oauth_flows WHERE state_hash = ?").run(hash);
		if (!flow || flow.expires_at < this.now())
			throw new AppError("This sign-in link expired. Start again.");
		if (!browser || sha256(browser) !== flow.browser_hash) {
			log.warn("oauth callback from another browser", {
				app: flow.app_id,
				user: flow.user_id,
			});
			throw new AppError(
				"Finish the sign-in in the browser that started it.",
				403,
			);
		}
		const device = this.o.db
			.query(
				"SELECT d.id FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ? AND d.user_id = ? AND d.revoked_at IS NULL AND u.disabled_at IS NULL",
			)
			.get(flow.device_id, flow.user_id);
		if (!device)
			throw new AppError("The device that started this sign-in is gone.", 403);
		const uid = flow.user_id;
		const row = this.row(uid, flow.app_id);
		if (!row?.auth_meta) throw new AppError("The app is gone.", 404);
		const meta = JSON.parse(row.auth_meta) as AuthMeta;
		const client = this.client(row);
		if (!client) throw new AppError("The app has no OAuth client.");
		try {
			const tokens = await exchangeCode({
				meta: meta.authServer,
				client,
				code,
				verifier: this.box().open(flow.verifier_enc, `flow:${hash}`),
				redirectUri: this.redirectUri,
				resource: meta.resource,
				http: this.http(),
				now: this.now(),
			});
			this.saveTokens(uid, row.id, tokens);
		} catch (err) {
			this.failConnect(uid, row.id, err);
		}
		return { ...(await this.finishConnect(uid, row.id)), userId: uid };
	}

	/** The provider sent the user back with an error (only the starting browser counts). */
	failOAuth(
		state: string,
		error: string,
		browser: string | null,
	): string | null {
		const hash = sha256(state);
		const flow = this.o.db
			.query(
				"SELECT user_id, app_id, browser_hash FROM oauth_flows WHERE state_hash = ?",
			)
			.get(hash) as {
			user_id: number;
			app_id: string;
			browser_hash: string;
		} | null;
		if (!flow || !browser || sha256(browser) !== flow.browser_hash) return null;
		this.o.db.query("DELETE FROM oauth_flows WHERE state_hash = ?").run(hash);
		const row = this.row(flow.user_id, flow.app_id);
		if (row && row.status !== "connected")
			this.patch(row.user_id, row.id, {
				status: "error",
				error: `Sign-in was not completed (${error.replace(/[^\w.-]/g, "").slice(0, 40)}).`,
			});
		return flow.app_id;
	}

	private async finishConnect(uid: number, id: string): Promise<AppView> {
		await this.refreshTools(uid, id);
		const t = this.now();
		this.patch(uid, id, { status: "connected", error: null, connected_at: t });
		// New apps start fully allowed for the router and every agent target; the allowlists
		// narrow that, and write tools still wait for approval.
		const existing = this.permissions(uid, id);
		for (const consumer of this.consumers()) {
			if (!existing[consumer])
				this.o.db
					.query(
						"INSERT INTO app_permissions (user_id, app_id, consumer, tools) VALUES (?, ?, ?, ?)",
					)
					.run(uid, id, consumer, JSON.stringify(["*"]));
		}
		log.info("app connected", { app: id, user: uid });
		return this.view(this.row(uid, id) as AppRow);
	}

	/** @internal */
	remove(uid: number, id: string): boolean {
		this.clients.delete(this.ck(uid, id));
		const res = this.o.db
			.query("DELETE FROM apps WHERE user_id = ? AND id = ?")
			.run(uid, id);
		if (res.changes) log.info("app removed", { app: id, user: uid });
		// The count includes the permission rows the foreign keys delete with it.
		return res.changes > 0;
	}

	/** Forgets a deleted user's clients and ends their runs (their rows are deleted with them). */
	forgetUser(uid: number): void {
		for (const k of [...this.clients.keys()])
			if (k.startsWith(`${uid}/`)) this.clients.delete(k);
		for (const [hash, run] of this.runs)
			if (run.userId === uid) this.runs.delete(hash);
	}

	// --- tokens and calls -----------------------------------------------------------------

	private async accessToken(
		uid: number,
		id: string,
		forceRefresh = false,
	): Promise<string | null> {
		const row = this.row(uid, id);
		if (!row) throw new AppError("No such app.", 404);
		if (row.auth === "none") return null;
		const t = this.tokens(row);
		if (!t) throw new AppError(`${row.name} is not connected.`, 409);
		const expiring =
			t.expires_at !== undefined && t.expires_at - this.now() < 60_000;
		if (row.auth !== "oauth" || !(forceRefresh || expiring))
			return t.access_token;
		if (!t.refresh_token) {
			if (forceRefresh || (t.expires_at ?? 0) < this.now()) {
				this.needsAuth(uid, id);
				throw new AppError(`${row.name} needs to be connected again.`, 409);
			}
			return t.access_token;
		}
		// One refresh at a time per app: refresh tokens may rotate.
		const key = this.ck(uid, id);
		let pending = this.refreshing.get(key);
		if (!pending) {
			const meta = JSON.parse(row.auth_meta ?? "null") as AuthMeta | null;
			const client = this.client(row);
			if (!meta || !client) {
				this.needsAuth(uid, id);
				throw new AppError(`${row.name} needs to be connected again.`, 409);
			}
			pending = refreshTokens({
				meta: meta.authServer,
				client,
				refreshToken: t.refresh_token,
				resource: meta.resource,
				http: this.http(),
				now: this.now(),
			}).finally(() => this.refreshing.delete(key));
			this.refreshing.set(key, pending);
		}
		try {
			const fresh = await pending;
			this.saveTokens(uid, id, fresh);
			return fresh.access_token;
		} catch {
			this.needsAuth(uid, id);
			throw new AppError(`${row.name} needs to be connected again.`, 409);
		}
	}

	private needsAuth(uid: number, id: string): void {
		this.patch(uid, id, { status: "needs_auth", error: "Sign in again." });
		log.warn("app needs sign-in", { app: id, user: uid });
	}

	private mcp(uid: number, id: string, url: string): McpClient {
		const key = this.ck(uid, id);
		let c = this.clients.get(key);
		if (!c) {
			let force = false;
			c = new McpClient(url, {
				token: async () => {
					const t = await this.accessToken(uid, id, force);
					force = false;
					return t;
				},
				fetch: this.o.fetch,
			});
			(c as McpClient & { forceRefresh?: () => void }).forceRefresh = () => {
				force = true;
			};
			this.clients.set(key, c);
		}
		return c;
	}

	/** Runs `fn` with the app's MCP client; on 401 refreshes the token once and retries. */
	private async withApp<T>(
		uid: number,
		id: string,
		fn: (c: McpClient) => Promise<T>,
	): Promise<T> {
		const row = this.row(uid, id);
		if (!row) throw new AppError("No such app.", 404);
		const c = this.mcp(uid, id, row.url);
		try {
			return await fn(c);
		} catch (err) {
			if (
				err instanceof McpHttpError &&
				(err.status === 401 || err.status === 403)
			) {
				if (row.auth !== "oauth") {
					this.needsAuth(uid, id);
					throw new AppError(
						`${row.name} rejected the token. Connect it again.`,
						409,
					);
				}
				(c as McpClient & { forceRefresh?: () => void }).forceRefresh?.();
				c.reset();
				try {
					return await fn(c);
				} catch (again) {
					if (
						again instanceof McpHttpError &&
						(again.status === 401 || again.status === 403)
					) {
						this.needsAuth(uid, id);
						throw new AppError(`${row.name} needs to be connected again.`, 409);
					}
					throw again;
				}
			}
			throw err;
		}
	}

	/** @internal */
	async refreshTools(uid: number, id: string): Promise<AppView> {
		const row = this.row(uid, id);
		if (!row) throw new AppError("No such app.", 404);
		let tools: ToolInfo[];
		try {
			tools = await this.withApp(uid, id, (c) => c.listTools());
		} catch (err) {
			if (err instanceof AppError) throw err;
			const msg = `Could not list ${row.name}'s tools.`;
			this.patch(uid, id, { status: "error", error: msg });
			throw new AppError(msg, 502);
		}
		this.patch(uid, id, { tools: JSON.stringify(tools), tools_at: this.now() });
		return this.view(this.row(uid, id) as AppRow);
	}

	/** @internal Calls a tool. Approval and allowlists are the caller's job. */
	async call(
		uid: number,
		appId: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<ToolResult> {
		const row = this.row(uid, appId);
		if (!row) throw new AppError(`The app "${appId}" is gone.`, 404);
		if (row.status !== "connected")
			throw new AppError(`${row.name} is not connected.`, 409);
		const res = await this.withApp(uid, appId, (c) => c.callTool(tool, args));
		this.patch(uid, appId, { last_used_at: this.now() });
		log.info("app tool called", {
			app: appId,
			tool,
			error: res.isError,
			user: uid,
		});
		return res;
	}

	/** Re-lists tools in the background when the cache is old. */
	private refreshStale(uid: number): void {
		for (const r of this.rows(uid)) {
			if (
				r.status === "connected" &&
				this.now() - (r.tools_at ?? 0) > TOOLS_STALE_MS
			)
				void this.refreshTools(uid, r.id).catch(() => {});
		}
	}

	// --- approval -------------------------------------------------------------------------

	/**
	 * @internal Why a call must wait for the user, or null. Destructive tools, and write tools
	 * whose hints do not say they are safe, always wait; so do write calls the risk backstop flags
	 * (messages to others, payments, deletions).
	 */
	approvalReason(
		uid: number,
		appId: string,
		tool: ToolInfo,
		args: Record<string, unknown>,
		transcript: string,
	): string | null {
		const row = this.row(uid, appId);
		const name = `${row?.name ?? appId} · ${tool.title ?? tool.annotations?.title ?? tool.name}`;
		const gate = toolGate(tool);
		if (gate === "destructive") return `${name} can delete or overwrite data.`;
		if (gate === "unknown")
			return `${name} changes data and does not say it is safe.`;
		if (tool.annotations?.readOnlyHint === true) return null;
		const risk = backstopRisk(transcript, JSON.stringify(args));
		return risk ? `${name}: classified as ${risk}.` : null;
	}

	/** @internal */
	findTool(uid: number, appId: string, name: string): ToolInfo | null {
		const row = this.row(uid, appId);
		return row ? (this.tools(row).find((t) => t.name === name) ?? null) : null;
	}

	// --- the router -----------------------------------------------------------------------

	/** @internal Tools the router may call directly for this user, named for the model. */
	routerTools(uid: number): RouterTool[] {
		this.refreshStale(uid);
		const out: RouterTool[] = [];
		for (const row of this.rows(uid)) {
			if (row.status !== "connected") continue;
			for (const tool of this.allowed(row, ROUTER_CONSUMER)) {
				if (out.length >= MAX_ROUTER_TOOLS) return out;
				out.push({
					name: exposedName("app_", row.id, tool.name, 64),
					appId: row.id,
					appName: row.name,
					tool,
				});
			}
		}
		return out;
	}

	/** @internal Connected apps and how many tools each consumer may use, for the router. */
	summary(
		uid: number,
		targets: string[] = this.o.targets,
	): {
		id: string;
		name: string;
		routerTools: number;
		targets: string[];
	}[] {
		return this.rows(uid)
			.filter((r) => r.status === "connected")
			.map((r) => ({
				id: r.id,
				name: r.name,
				routerTools: this.allowed(r, ROUTER_CONSUMER).length,
				targets: targets.filter(
					(t) => this.o.targets.includes(t) && this.allowed(r, t).length > 0,
				),
			}));
	}

	// --- agent runs through the local proxy -----------------------------------------------

	/** @internal Whether an agent target may use any of this user's app tools. */
	targetHasApps(uid: number, targetId: string): boolean {
		return this.rows(uid).some(
			(r) => r.status === "connected" && this.allowed(r, targetId).length > 0,
		);
	}

	/**
	 * @internal Opens a run: a short-lived token, valid only for this note's agent run, only for
	 * the note owner's apps, and only for the tools that user enabled for this target. `close()`
	 * revokes it.
	 */
	openRun(
		uid: number,
		p: {
			noteId: string;
			targetId: string;
			transcript: string;
			timeoutMs: number;
		},
	): RunHandle | null {
		if (!this.enabled || !this.proxyUp || !this.targetHasApps(uid, p.targetId))
			return null;
		const token = `sbr_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const hash = sha256(token);
		const run: Run = {
			userId: uid,
			noteId: p.noteId,
			targetId: p.targetId,
			transcript: p.transcript,
			expiresAt: this.now() + p.timeoutMs + 30_000,
			blocked: [],
			calls: 0,
		};
		this.runs.set(hash, run);
		return {
			token,
			url: this.o.proxyUrl,
			close: () => {
				this.runs.delete(hash);
				return run.blocked;
			},
		};
	}

	/** The run a proxy token belongs to, or null when unknown or expired. */
	runFor(token: string): Run | null {
		if (!token.startsWith("sbr_") || token.length > 100) return null;
		const hash = sha256(token);
		const run = this.runs.get(hash);
		if (!run) return null;
		if (run.expiresAt < this.now()) {
			this.runs.delete(hash);
			return null;
		}
		return run;
	}

	/** Tools a run may see (its own user's apps only), named `<app>__<tool>`. */
	runTools(run: Run): { name: string; appId: string; tool: ToolInfo }[] {
		const out: { name: string; appId: string; tool: ToolInfo }[] = [];
		for (const row of this.rows(run.userId)) {
			if (row.status !== "connected") continue;
			for (const tool of this.allowed(row, run.targetId))
				out.push({
					name: exposedName("", row.id, tool.name, 48),
					appId: row.id,
					tool,
				});
		}
		return out;
	}

	/** A tool call from an agent run: allowlist, approval queue, then the call. */
	async runCall(
		run: Run,
		name: string,
		args: Record<string, unknown>,
	): Promise<ToolResult> {
		const entry = this.runTools(run).find((t) => t.name === name);
		if (!entry)
			return textResult(
				`Unknown or not allowed tool: ${name.slice(0, 80)}`,
				true,
			);
		if (++run.calls > MAX_CALLS_PER_RUN)
			return textResult("Too many tool calls in this run.", true);
		const reason = this.approvalReason(
			run.userId,
			entry.appId,
			entry.tool,
			args,
			run.transcript,
		);
		if (reason) {
			if (run.blocked.length >= MAX_BLOCKED_PER_RUN)
				return textResult(
					"Not run: too many actions are already waiting for approval.",
					true,
				);
			run.blocked.push({
				app: entry.appId,
				tool: entry.tool.name,
				args,
				reason,
			});
			log.info("app tool call queued for approval", {
				app: entry.appId,
				tool: entry.tool.name,
				note: run.noteId,
			});
			return textResult(
				"Not run yet: this action needs the user's approval in Springbud. It is queued and runs exactly as requested once the user approves. Tell the user it is waiting for approval; do not try another way.",
				false,
			);
		}
		try {
			return await this.call(run.userId, entry.appId, entry.tool.name, args);
		} catch (err) {
			return textResult(
				err instanceof AppError ? err.message : "The app call failed.",
				true,
			);
		}
	}
}

/** One user's connected apps: the gateway's methods, bound to that user. */
export class UserApps {
	constructor(
		private readonly g: AppGateway,
		readonly userId: number,
	) {}

	get enabled(): boolean {
		return this.g.enabled;
	}

	list(): AppView[] {
		return this.g.rows(this.userId).map((r) => this.g.view(r));
	}

	get(id: string): AppView | null {
		const row = this.g.row(this.userId, id);
		return row ? this.g.view(row) : null;
	}

	/** Name and status only, for the admin's user list (no tools, scopes or URLs). */
	statuses(): { name: string; status: AppStatus }[] {
		return this.g
			.rows(this.userId)
			.map((r) => ({ name: r.name, status: r.status }));
	}

	presets(): PresetView[] {
		return this.g.presets(this.userId);
	}

	add(
		input: { preset?: string; url?: string; name?: string; token?: string },
		binding: FlowBinding,
	): Promise<ConnectResult> {
		return this.g.add(this.userId, input, binding);
	}

	connect(
		id: string,
		token: string | undefined,
		binding: FlowBinding,
	): Promise<ConnectResult> {
		return this.g.connect(this.userId, id, token, binding);
	}

	remove(id: string): boolean {
		return this.g.remove(this.userId, id);
	}

	refreshTools(id: string): Promise<AppView> {
		return this.g.refreshTools(this.userId, id);
	}

	setPermission(id: string, consumer: string, tools: string[] | "*"): AppView {
		return this.g.setPermission(this.userId, id, consumer, tools);
	}

	routerTools(): RouterTool[] {
		return this.g.routerTools(this.userId);
	}

	summary(targets?: string[]) {
		return this.g.summary(this.userId, targets);
	}

	call(
		appId: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<ToolResult> {
		return this.g.call(this.userId, appId, tool, args);
	}

	approvalReason(
		appId: string,
		tool: ToolInfo,
		args: Record<string, unknown>,
		transcript: string,
	): string | null {
		return this.g.approvalReason(this.userId, appId, tool, args, transcript);
	}

	findTool(appId: string, name: string): ToolInfo | null {
		return this.g.findTool(this.userId, appId, name);
	}

	targetHasApps(targetId: string): boolean {
		return this.g.targetHasApps(this.userId, targetId);
	}

	openRun(p: {
		noteId: string;
		targetId: string;
		transcript: string;
		timeoutMs: number;
	}): RunHandle | null {
		return this.g.openRun(this.userId, p);
	}
}

export function textResult(text: string, isError: boolean): ToolResult {
	return { content: [{ type: "text", text }], isError };
}
