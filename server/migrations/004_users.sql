-- Household members. Each user has their own devices, notes, conversations, connected apps and
-- agent account (the Unix account sb-u<id> with the uid stored here, so it stays the same across
-- restarts and image updates). Ids are never reused (AUTOINCREMENT), so neither are uids.
--
-- The existing single-user installation becomes user 1 (an admin): every device, note,
-- conversation, setting and connected app is assigned to it, and device tokens stay valid.
-- The whole file runs in one transaction with the schema version bump (see db.ts), so it is
-- applied completely or not at all, and only once.
CREATE TABLE IF NOT EXISTS users (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL COLLATE NOCASE UNIQUE,
	is_admin INTEGER NOT NULL DEFAULT 0,
	unix_uid INTEGER NOT NULL UNIQUE,
	created_at INTEGER NOT NULL,
	disabled_at INTEGER,
	-- Per-user overrides of DAILY_NOTE_LIMIT / DAILY_SPEND_LIMIT_USD (NULL: the default; 0: none).
	daily_note_limit INTEGER,
	daily_spend_limit_usd REAL,
	-- Push notifications for this user (NULL: NTFY_URL for user 1, none for others).
	ntfy_url TEXT
);
INSERT OR IGNORE INTO users (id, name, is_admin, unix_uid, created_at)
VALUES (1, 'owner', 1, 20001, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

-- Devices and pairing codes belong to a user. Admin rights are per user now; devices.is_admin is
-- no longer read.
ALTER TABLE devices ADD COLUMN user_id INTEGER REFERENCES users (id) ON DELETE CASCADE;
UPDATE devices SET user_id = 1 WHERE user_id IS NULL;
CREATE INDEX devices_user ON devices (user_id);
CREATE TRIGGER devices_user_required BEFORE INSERT ON devices WHEN NEW.user_id IS NULL
BEGIN SELECT RAISE(ABORT, 'devices.user_id is required'); END;

ALTER TABLE pairing_codes ADD COLUMN user_id INTEGER REFERENCES users (id) ON DELETE CASCADE;
UPDATE pairing_codes SET user_id = 1 WHERE user_id IS NULL;
CREATE TRIGGER pairing_codes_user_required BEFORE INSERT ON pairing_codes WHEN NEW.user_id IS NULL
BEGIN SELECT RAISE(ABORT, 'pairing_codes.user_id is required'); END;

ALTER TABLE notes ADD COLUMN user_id INTEGER REFERENCES users (id) ON DELETE CASCADE;
UPDATE notes SET user_id = 1 WHERE user_id IS NULL;
CREATE INDEX notes_user_updated ON notes (user_id, updated_at);
CREATE TRIGGER notes_user_required BEFORE INSERT ON notes WHEN NEW.user_id IS NULL
BEGIN SELECT RAISE(ABORT, 'notes.user_id is required'); END;

-- Conversations (the CLIs' sessions) are per user and target.
CREATE TABLE conversations_new (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	target_id TEXT NOT NULL,
	conv_key TEXT NOT NULL,
	session_ref TEXT,
	created_at INTEGER NOT NULL,
	last_used_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, target_id, conv_key)
);
INSERT INTO conversations_new (user_id, target_id, conv_key, session_ref, created_at, last_used_at)
SELECT 1, target_id, conv_key, session_ref, created_at, last_used_at FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_new RENAME TO conversations;

-- Per-user settings: conversation mode and enabled state per target ("mode:<target>",
-- "enabled:<target>"). The installation-wide `settings` table keeps everything else.
CREATE TABLE user_settings (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	key TEXT NOT NULL,
	value TEXT NOT NULL,
	PRIMARY KEY (user_id, key)
);
INSERT INTO user_settings (user_id, key, value)
SELECT 1, key, value FROM settings WHERE key LIKE 'mode:%';
DELETE FROM settings WHERE key LIKE 'mode:%';

-- Daily usage for the per-user caps (day = YYYY-MM-DD in TIMEZONE).
CREATE TABLE usage_daily (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	day TEXT NOT NULL,
	notes INTEGER NOT NULL DEFAULT 0,
	cost_usd REAL NOT NULL DEFAULT 0,
	PRIMARY KEY (user_id, day)
);

-- Connected apps are per user: two people can each connect the same app as themselves. The new
-- tables reference apps_new and follow it when it is renamed; the old child tables are dropped
-- before the old apps table, so no cascade runs on the copied rows.
-- aad = 1 marks tokens sealed with the single-user context; the server re-seals them, bound to
-- the user, on its next start (aad = 2).
CREATE TABLE apps_new (
	user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	id TEXT NOT NULL,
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
	last_used_at INTEGER,
	aad INTEGER NOT NULL DEFAULT 2,
	PRIMARY KEY (user_id, id)
);
INSERT INTO apps_new (user_id, id, name, preset, url, auth, status, error, scopes, auth_meta,
	client_enc, tokens_enc, tools, tools_at, created_at, updated_at, connected_at, last_used_at, aad)
SELECT 1, id, name, preset, url, auth, status, error, scopes, auth_meta, client_enc, tokens_enc,
	tools, tools_at, created_at, updated_at, connected_at, last_used_at, 1 FROM apps;

CREATE TABLE app_permissions_new (
	user_id INTEGER NOT NULL,
	app_id TEXT NOT NULL,
	consumer TEXT NOT NULL,
	tools TEXT NOT NULL,
	PRIMARY KEY (user_id, app_id, consumer),
	FOREIGN KEY (user_id, app_id) REFERENCES apps_new (user_id, id) ON DELETE CASCADE
);
INSERT INTO app_permissions_new (user_id, app_id, consumer, tools)
SELECT 1, app_id, consumer, tools FROM app_permissions;

-- A sign-in is bound to the user, the device and the browser that started it. Sign-ins in
-- progress during the upgrade are dropped (they last 10 minutes; start again).
CREATE TABLE oauth_flows_new (
	state_hash TEXT PRIMARY KEY,
	user_id INTEGER NOT NULL,
	app_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	browser_hash TEXT NOT NULL,
	verifier_enc TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	FOREIGN KEY (user_id, app_id) REFERENCES apps_new (user_id, id) ON DELETE CASCADE
);

DROP TABLE oauth_flows;
DROP TABLE app_permissions;
DROP TABLE apps;
ALTER TABLE apps_new RENAME TO apps;
ALTER TABLE app_permissions_new RENAME TO app_permissions;
ALTER TABLE oauth_flows_new RENAME TO oauth_flows;
