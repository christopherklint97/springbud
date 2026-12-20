-- Each user's own MCP servers for a Claude Code target, on top of the target's mcpConfig file
-- (the installation default, shared by every user). The config may carry tokens in headers, so
-- it is sealed with SECRETS_KEY (AES-256-GCM, bound to the user and target).
CREATE TABLE mcp_overrides (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	target_id TEXT NOT NULL,
	config_enc TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, target_id)
);
