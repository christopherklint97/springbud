// Remote MCP servers that are one tap to add. Each was checked against the server's own OAuth
// metadata (see README, "Connected apps"). Servers without dynamic client registration need a
// client registered with the provider, given as OAUTH_CLIENT_ID_<ID> / OAUTH_CLIENT_SECRET_<ID>.
import type { AuthServerMetadata } from "./oauth.ts";

export type Preset = {
	id: string;
	name: string;
	url: string;
	description: string;
	/** How a user signs in: oauth (optionally a token instead), or a pasted token only. */
	auth: "oauth" | "bearer";
	/** Accepts a personal access token as an alternative to OAuth. */
	acceptsToken?: boolean;
	/** The provider has no dynamic client registration: a pre-registered client is required. */
	needsClient?: boolean;
	/** Where to register that client (shown to the user). */
	clientHelp?: string;
	scopes?: string[];
	extraAuthParams?: Record<string, string>;
	/** Authorization server metadata to use when the server's own is incomplete. */
	authServer?: Partial<AuthServerMetadata>;
	/** The provider supports PKCE even though its metadata does not say so. */
	pkceVouched?: boolean;
};

export const PRESETS: Preset[] = [
	{
		id: "familjen",
		name: "Familjen AB",
		url: "https://familjen-ab.christopherklint.com/mcp",
		description: "Shopping list, calendar, tasks and notes for the family.",
		auth: "oauth",
		acceptsToken: true,
	},
	{
		id: "slack",
		name: "Slack",
		url: "https://mcp.slack.com/mcp",
		description: "Search and read channels, send messages, canvases.",
		auth: "oauth",
		needsClient: true,
		clientHelp:
			"Create a Slack app with the MCP feature on (api.slack.com/apps) and set its client id and secret.",
	},
	{
		id: "github",
		name: "GitHub",
		url: "https://api.githubcopilot.com/mcp/",
		description: "Repositories, issues and pull requests.",
		auth: "oauth",
		acceptsToken: true,
		needsClient: true,
		clientHelp:
			"Create a GitHub OAuth app (github.com/settings/developers), or paste a fine-grained personal access token instead.",
		scopes: ["repo", "read:org", "read:user"],
		pkceVouched: true,
		authServer: {
			authorization_endpoint: "https://github.com/login/oauth/authorize",
			token_endpoint: "https://github.com/login/oauth/access_token",
			token_endpoint_auth_methods_supported: ["client_secret_post"],
		},
	},
	{
		id: "notion",
		name: "Notion",
		url: "https://mcp.notion.com/mcp",
		description: "Search, read and edit pages and databases.",
		auth: "oauth",
	},
	{
		id: "linear",
		name: "Linear",
		url: "https://mcp.linear.app/mcp",
		description: "Issues, projects and comments.",
		auth: "oauth",
	},
	{
		id: "google_calendar",
		name: "Google Calendar",
		url: "https://calendarmcp.googleapis.com/mcp/v1",
		description: "Read, create and change calendar events.",
		auth: "oauth",
		needsClient: true,
		clientHelp:
			"Create an OAuth client (type: web application) in Google Cloud Console with this server's callback URL, and enable the Calendar API.",
		scopes: [
			"https://www.googleapis.com/auth/calendar.events",
			"https://www.googleapis.com/auth/calendar.readonly",
		],
		// Google issues a refresh token only for offline access with consent.
		extraAuthParams: { access_type: "offline", prompt: "consent" },
	},
];

export function presetById(id: string | null | undefined): Preset | undefined {
	return PRESETS.find((p) => p.id === id);
}

/** Environment variable names of a pre-registered OAuth client for an app id. */
export function clientEnvNames(appId: string): { id: string; secret: string } {
	const key = appId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
	return {
		id: `OAUTH_CLIENT_ID_${key}`,
		secret: `OAUTH_CLIENT_SECRET_${key}`,
	};
}
