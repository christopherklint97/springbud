-- Connected apps: remote MCP servers the user signed in to. Tokens and client secrets are
-- encrypted with SECRETS_KEY (AES-256-GCM); everything else is plain.
CREATE TABLE apps (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	preset TEXT,
	url TEXT NOT NULL,
	auth TEXT NOT NULL,
	status TEXT NOT NULL,
	error TEXT,
	scopes TEXT,
	auth_meta TEXT,
	client_enc TEXT,
	tokens_enc TEXT,
	tools TEXT,
	tools_at INTEGER,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	connected_at INTEGER,
	last_used_at INTEGER
);

-- Which tools of an app the router and each agent target may use: a JSON array of tool names,
-- or ["*"] for all.
CREATE TABLE app_permissions (
	app_id TEXT NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
	consumer TEXT NOT NULL,
	tools TEXT NOT NULL,
	PRIMARY KEY (app_id, consumer)
);

-- Sign-ins in progress: the state is stored hashed, the PKCE verifier encrypted.
CREATE TABLE oauth_flows (
	state_hash TEXT PRIMARY KEY,
	app_id TEXT NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
	verifier_enc TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);

-- App tool calls waiting for the user's approval (JSON), and what has run so far.
ALTER TABLE notes ADD COLUMN action TEXT;
