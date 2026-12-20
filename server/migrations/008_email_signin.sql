-- Invite-only sign-in by email. Email addresses are stored normalised (trimmed, lower case) and
-- only here: never in logs.
--
-- A user may have an email address to sign in with (set and verified by themselves). The first
-- sign-in of an invited address creates its user.
ALTER TABLE users ADD COLUMN email TEXT;
CREATE UNIQUE INDEX users_email ON users (email) WHERE email IS NOT NULL;

-- The invite list (allowlist), managed by admins. An entry stays after its user joined (the
-- user's email shows it), and goes with that user when they are deleted.
CREATE TABLE invites (
	email TEXT PRIMARY KEY,
	created_at INTEGER NOT NULL,
	invited_by INTEGER REFERENCES users (id) ON DELETE SET NULL
);

-- Someone who is not on the list asked for access. An admin approves (the address goes on the
-- invite list) or denies (kept as denied, so a repeat neither notifies nor shows again).
CREATE TABLE access_requests (
	email TEXT PRIMARY KEY,
	first_at INTEGER NOT NULL,
	last_at INTEGER NOT NULL,
	count INTEGER NOT NULL DEFAULT 1,
	denied_at INTEGER
);

-- One-time codes sent by email: 6 digits, stored as a salted hash, single use, valid for 10
-- minutes and for at most 5 attempts. purpose: signin (anyone with an invited or registered
-- address) or verify (a signed-in user confirming a new address for their account).
CREATE TABLE email_codes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	email TEXT NOT NULL,
	purpose TEXT NOT NULL,
	user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
	salt TEXT NOT NULL,
	code_hash TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	used_at INTEGER
);
CREATE INDEX email_codes_lookup ON email_codes (email, purpose);
