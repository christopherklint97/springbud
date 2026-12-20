// The MCP authorization client (OAuth 2.1, as in the MCP authorization spec): protected
// resource metadata (RFC 9728) → authorization server metadata (RFC 8414 / OpenID discovery) →
// client registration (pre-registered, or dynamic per RFC 7591) → authorization code with PKCE
// (S256) and the resource indicator (RFC 8707) → token refresh.
//
// Nothing here logs. Callers store what it returns encrypted.

export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export type HttpOptions = {
	fetch?: FetchLike;
	/** Allow http:// URLs (local development and tests only). */
	allowHttp?: boolean;
	timeoutMs?: number;
};

export type ResourceMetadata = {
	resource?: string;
	authorization_servers?: string[];
	scopes_supported?: string[];
};

export type AuthServerMetadata = {
	issuer?: string;
	authorization_endpoint: string;
	token_endpoint: string;
	registration_endpoint?: string;
	code_challenge_methods_supported?: string[];
	token_endpoint_auth_methods_supported?: string[];
	scopes_supported?: string[];
};

export type ClientInfo = {
	client_id: string;
	client_secret?: string;
	/** Where the client came from: environment, dynamic registration. */
	source: "env" | "dcr";
};

export type Tokens = {
	access_token: string;
	token_type: string;
	refresh_token?: string;
	/** Epoch ms; absent when the server gave no lifetime. */
	expires_at?: number;
	scope?: string;
};

export type Discovery = {
	/** False when the server answers without authorization. */
	requiresAuth: boolean;
	/** The canonical resource URI to request tokens for. */
	resource: string;
	resourceMeta: ResourceMetadata | null;
	authServer: AuthServerMetadata | null;
	/** Scope from the server's challenge, or its advertised scopes; null to omit. */
	scope: string | null;
};

export class OAuthError extends Error {}

function assertUrl(url: string, allowHttp: boolean | undefined): URL {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		throw new OAuthError("not a valid URL");
	}
	if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) {
		throw new OAuthError(`only https URLs are allowed (${u.host})`);
	}
	if (u.username || u.password)
		throw new OAuthError("URLs with credentials are not allowed");
	return u;
}

async function http(
	url: string,
	init: RequestInit,
	o: HttpOptions,
): Promise<Response> {
	assertUrl(url, o.allowHttp);
	return (o.fetch ?? fetch)(url, {
		...init,
		// Never follow a redirect with a request that carries a code or secret.
		redirect: init.method && init.method !== "GET" ? "manual" : "follow",
		signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
	});
}

async function getJson<T>(url: string, o: HttpOptions): Promise<T | null> {
	try {
		const res = await http(
			url,
			{ method: "GET", headers: { Accept: "application/json" } },
			o,
		);
		if (!res.ok) return null;
		const type = res.headers.get("content-type") ?? "";
		if (!type.includes("json")) return null;
		return (await res.json()) as T;
	} catch (err) {
		if (err instanceof OAuthError) throw err;
		return null;
	}
}

/** The canonical resource URI of an MCP server URL: no fragment, no trailing slash quirks. */
export function canonicalResource(url: string): string {
	const u = new URL(url);
	u.hash = "";
	return u.toString();
}

/** Parses `WWW-Authenticate: Bearer resource_metadata="…", scope="…"`. */
export function parseWwwAuthenticate(
	header: string | null,
): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const m of header.matchAll(/([a-zA-Z_]+)="([^"]*)"/g))
		out[(m[1] as string).toLowerCase()] = m[2] as string;
	return out;
}

/** Well-known locations of the protected resource metadata, most specific first. */
export function resourceMetadataUrls(mcpUrl: string): string[] {
	const u = new URL(mcpUrl);
	const path = u.pathname.replace(/\/+$/, "");
	const urls: string[] = [];
	if (path && path !== "/")
		urls.push(`${u.origin}/.well-known/oauth-protected-resource${path}`);
	urls.push(`${u.origin}/.well-known/oauth-protected-resource`);
	return urls;
}

/** Well-known locations of authorization server metadata for an issuer (RFC 8414 + OIDC). */
export function authServerMetadataUrls(issuer: string): string[] {
	const u = new URL(issuer);
	const path = u.pathname.replace(/\/+$/, "");
	if (!path)
		return [
			`${u.origin}/.well-known/oauth-authorization-server`,
			`${u.origin}/.well-known/openid-configuration`,
		];
	return [
		`${u.origin}/.well-known/oauth-authorization-server${path}`,
		`${u.origin}/.well-known/openid-configuration${path}`,
		`${u.origin}${path}/.well-known/openid-configuration`,
	];
}

const INIT_BODY = JSON.stringify({
	jsonrpc: "2.0",
	id: 0,
	method: "initialize",
	params: {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "springbud", version: "1" },
	},
});

/**
 * Finds out how to authorize against an MCP server: probes it without a token, then reads the
 * protected resource metadata and the authorization server's metadata.
 */
export async function discover(
	mcpUrl: string,
	o: HttpOptions = {},
): Promise<Discovery> {
	assertUrl(mcpUrl, o.allowHttp);
	let challenge: Record<string, string> = {};
	let status = 0;
	try {
		const res = await http(
			mcpUrl,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: INIT_BODY,
			},
			o,
		);
		status = res.status;
		challenge = parseWwwAuthenticate(res.headers.get("www-authenticate"));
		await res.body?.cancel().catch(() => {});
	} catch (err) {
		if (err instanceof OAuthError) throw err;
		throw new OAuthError("the server did not answer");
	}

	let resourceMeta: ResourceMetadata | null = null;
	const candidates = challenge.resource_metadata
		? [challenge.resource_metadata, ...resourceMetadataUrls(mcpUrl)]
		: resourceMetadataUrls(mcpUrl);
	for (const url of candidates) {
		resourceMeta = await getJson<ResourceMetadata>(url, o);
		if (resourceMeta?.authorization_servers?.length) break;
		resourceMeta = null;
	}

	if (!resourceMeta && status !== 401 && status !== 403) {
		return {
			requiresAuth: false,
			resource: canonicalResource(mcpUrl),
			resourceMeta: null,
			authServer: null,
			scope: null,
		};
	}

	// Without resource metadata (older servers), the MCP server's origin is the issuer.
	const issuer =
		resourceMeta?.authorization_servers?.[0] ?? new URL(mcpUrl).origin;
	let authServer: AuthServerMetadata | null = null;
	for (const url of authServerMetadataUrls(issuer)) {
		const meta = await getJson<AuthServerMetadata>(url, o);
		if (meta?.authorization_endpoint && meta.token_endpoint) {
			authServer = meta;
			break;
		}
	}
	if (!authServer && !resourceMeta) {
		const origin = new URL(issuer).origin;
		authServer = {
			authorization_endpoint: `${origin}/authorize`,
			token_endpoint: `${origin}/token`,
			registration_endpoint: `${origin}/register`,
			code_challenge_methods_supported: ["S256"],
		};
	}
	const resource = resourceMeta?.resource ?? canonicalResource(mcpUrl);
	const scope =
		challenge.scope ||
		(resourceMeta?.scopes_supported?.length
			? resourceMeta.scopes_supported.join(" ")
			: null);
	return {
		requiresAuth: true,
		resource,
		resourceMeta,
		authServer,
		scope,
	};
}

/** PKCE: a random verifier and its S256 challenge. */
export function pkce(): { verifier: string; challenge: string } {
	const verifier = Buffer.from(
		crypto.getRandomValues(new Uint8Array(32)),
	).toString("base64url");
	const challenge = new Bun.CryptoHasher("sha256")
		.update(verifier)
		.digest("base64url");
	return { verifier, challenge };
}

export function randomState(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
		"base64url",
	);
}

/** Dynamic client registration (RFC 7591) as a public client with PKCE. */
export async function registerClient(
	meta: AuthServerMetadata,
	redirectUri: string,
	o: HttpOptions = {},
	clientName = "Springbud",
): Promise<ClientInfo> {
	if (!meta.registration_endpoint)
		throw new OAuthError(
			"the server does not support dynamic client registration",
		);
	const methods = meta.token_endpoint_auth_methods_supported;
	const authMethod =
		!methods || methods.includes("none")
			? "none"
			: methods.includes("client_secret_basic")
				? "client_secret_basic"
				: "client_secret_post";
	const res = await http(
		meta.registration_endpoint,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({
				client_name: clientName,
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: authMethod,
			}),
		},
		o,
	);
	if (!res.ok)
		throw new OAuthError(`client registration failed (HTTP ${res.status})`);
	const body = (await res.json()) as {
		client_id?: unknown;
		client_secret?: unknown;
	};
	if (typeof body.client_id !== "string" || !body.client_id)
		throw new OAuthError("client registration returned no client_id");
	return {
		client_id: body.client_id,
		...(typeof body.client_secret === "string" && body.client_secret
			? { client_secret: body.client_secret }
			: {}),
		source: "dcr",
	};
}

/** Refuses servers that do not advertise PKCE with S256 (unless a preset vouches for it). */
export function assertPkce(meta: AuthServerMetadata, vouched = false): void {
	if (vouched) return;
	if (!meta.code_challenge_methods_supported?.includes("S256"))
		throw new OAuthError(
			"the authorization server does not advertise PKCE (S256)",
		);
}

export function authorizeUrl(p: {
	meta: AuthServerMetadata;
	client: ClientInfo;
	redirectUri: string;
	state: string;
	challenge: string;
	resource: string;
	scope: string | null;
	extraParams?: Record<string, string>;
	allowHttp?: boolean;
}): string {
	const u = assertUrl(p.meta.authorization_endpoint, p.allowHttp);
	const q = u.searchParams;
	q.set("response_type", "code");
	q.set("client_id", p.client.client_id);
	q.set("redirect_uri", p.redirectUri);
	q.set("state", p.state);
	q.set("code_challenge", p.challenge);
	q.set("code_challenge_method", "S256");
	q.set("resource", p.resource);
	if (p.scope) q.set("scope", p.scope);
	for (const [k, v] of Object.entries(p.extraParams ?? {})) q.set(k, v);
	return u.toString();
}

function clientAuth(
	meta: AuthServerMetadata,
	client: ClientInfo,
	form: URLSearchParams,
	headers: Record<string, string>,
): void {
	if (!client.client_secret) {
		form.set("client_id", client.client_id);
		return;
	}
	const methods = meta.token_endpoint_auth_methods_supported ?? [
		"client_secret_basic",
	];
	if (
		methods.includes("client_secret_basic") &&
		!methods.includes("client_secret_post")
	) {
		const enc = (s: string) => encodeURIComponent(s);
		headers.Authorization = `Basic ${Buffer.from(`${enc(client.client_id)}:${enc(client.client_secret)}`).toString("base64")}`;
		return;
	}
	form.set("client_id", client.client_id);
	form.set("client_secret", client.client_secret);
}

async function tokenRequest(
	meta: AuthServerMetadata,
	client: ClientInfo,
	form: URLSearchParams,
	o: HttpOptions,
	now: number,
): Promise<Tokens> {
	const headers: Record<string, string> = {
		"Content-Type": "application/x-www-form-urlencoded",
		Accept: "application/json",
	};
	clientAuth(meta, client, form, headers);
	const res = await http(
		meta.token_endpoint,
		{ method: "POST", headers, body: form.toString() },
		o,
	);
	const text = await res.text();
	let body: Record<string, unknown> = {};
	try {
		body = JSON.parse(text) as Record<string, unknown>;
	} catch {
		// Some servers answer form-encoded.
		body = Object.fromEntries(new URLSearchParams(text));
	}
	// Slack-style responses nest the user token.
	const nested = body.authed_user as Record<string, unknown> | undefined;
	const src =
		typeof body.access_token === "string"
			? body
			: nested && typeof nested.access_token === "string"
				? nested
				: body;
	if (!res.ok || typeof src.access_token !== "string" || !src.access_token) {
		const code =
			typeof body.error === "string" ? body.error.slice(0, 60) : "no token";
		throw new OAuthError(
			`the token request failed (HTTP ${res.status}, ${code})`,
		);
	}
	const expiresIn = Number(src.expires_in);
	return {
		access_token: src.access_token,
		token_type: typeof src.token_type === "string" ? src.token_type : "Bearer",
		...(typeof src.refresh_token === "string" && src.refresh_token
			? { refresh_token: src.refresh_token }
			: {}),
		...(Number.isFinite(expiresIn) && expiresIn > 0
			? { expires_at: now + expiresIn * 1000 }
			: {}),
		...(typeof src.scope === "string" ? { scope: src.scope } : {}),
	};
}

export async function exchangeCode(p: {
	meta: AuthServerMetadata;
	client: ClientInfo;
	code: string;
	verifier: string;
	redirectUri: string;
	resource: string;
	http?: HttpOptions;
	now?: number;
}): Promise<Tokens> {
	const form = new URLSearchParams({
		grant_type: "authorization_code",
		code: p.code,
		redirect_uri: p.redirectUri,
		code_verifier: p.verifier,
		resource: p.resource,
	});
	return tokenRequest(
		p.meta,
		p.client,
		form,
		p.http ?? {},
		p.now ?? Date.now(),
	);
}

/** Refreshes an access token. A server that rotates refresh tokens returns a new one. */
export async function refreshTokens(p: {
	meta: AuthServerMetadata;
	client: ClientInfo;
	refreshToken: string;
	resource: string;
	http?: HttpOptions;
	now?: number;
}): Promise<Tokens> {
	const form = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: p.refreshToken,
		resource: p.resource,
	});
	const t = await tokenRequest(
		p.meta,
		p.client,
		form,
		p.http ?? {},
		p.now ?? Date.now(),
	);
	return { ...t, refresh_token: t.refresh_token ?? p.refreshToken };
}
