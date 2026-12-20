-- Devices hold long-lived bearer tokens; only the SHA-256 of a token is stored.
CREATE TABLE devices (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	created_at INTEGER NOT NULL,
	last_seen_at INTEGER,
	revoked_at INTEGER
);

-- One-time pairing codes from the admin CLI; only the SHA-256 is stored.
CREATE TABLE pairing_codes (
	code_hash TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	used_at INTEGER,
	device_id TEXT
);

CREATE TABLE notes (
	id TEXT PRIMARY KEY,
	device_id TEXT NOT NULL,
	idempotency_key TEXT NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	audio_path TEXT,
	audio_mime TEXT,
	audio_bytes INTEGER,
	client_transcript TEXT,
	language TEXT,
	requested_target TEXT,
	transcript TEXT,
	target_id TEXT,
	instruction TEXT,
	risk TEXT,
	approval_reason TEXT,
	conversation_key TEXT,
	session_ref TEXT,
	result TEXT,
	summary TEXT,
	error TEXT,
	finished_at INTEGER,
	UNIQUE (device_id, idempotency_key)
);
CREATE INDEX notes_updated ON notes (updated_at);
CREATE INDEX notes_status ON notes (status);

-- Conversation key per target → the target's own session or thread id.
CREATE TABLE conversations (
	target_id TEXT NOT NULL,
	conv_key TEXT NOT NULL,
	session_ref TEXT,
	created_at INTEGER NOT NULL,
	last_used_at INTEGER NOT NULL,
	PRIMARY KEY (target_id, conv_key)
);

CREATE TABLE settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
