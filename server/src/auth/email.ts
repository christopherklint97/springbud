// Invite-only sign-in by email: the invite list, access requests and one-time codes. Addresses
// are stored normalised and only in the database (never logged). Whether an address is invited,
// registered or waiting is never told to the person asking: see signInStart in http/app.ts.
import type { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { sha256 } from "./tokens.ts";

export const CODE_TTL_MS = 10 * 60_000;
export const MAX_CODE_ATTEMPTS = 5;
export type CodePurpose = "signin" | "verify";

export class EmailError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

/** Trimmed and lower-cased; the one form addresses are compared and stored in. */
export function normalizeEmail(input: unknown): string {
	return typeof input === "string" ? input.trim().toLowerCase() : "";
}

// Deliberately simple: one @, no spaces, a dot in the domain, sensible lengths.
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.][^\s@]{0,251}\.[^\s@.]{2,63}$/;

export function validEmail(email: string): boolean {
	return email.length <= 254 && EMAIL_RE.test(email) && !email.includes("..");
}

/** A normalised, valid address, or an EmailError. */
export function parseEmail(input: unknown): string {
	const email = normalizeEmail(input);
	if (!validEmail(email)) throw new EmailError("Enter a valid email address.");
	return email;
}

/** A short, stable reference to an address for rate-limit keys (never the address itself). */
export function emailKey(email: string): string {
	return sha256(`springbud-email:${email}`).slice(0, 24);
}

// --- invites -------------------------------------------------------------------------------

export type Invite = {
	email: string;
	createdAt: string;
	/** A user signs in with this address (they joined, or set it as their own). */
	joined: boolean;
};

export function isInvited(db: Database, email: string): boolean {
	return Boolean(
		db
			.query("SELECT 1 FROM invites WHERE email = ?")
			.get(normalizeEmail(email)),
	);
}

/** Adds an address to the invite list (and clears its access request). True when it is new. */
export function addInvite(
	db: Database,
	input: unknown,
	invitedBy: number | null,
	now = Date.now(),
): { email: string; added: boolean } {
	const email = parseEmail(input);
	return db.transaction(() => {
		const added =
			db
				.query(
					"INSERT OR IGNORE INTO invites (email, created_at, invited_by) VALUES (?, ?, ?)",
				)
				.run(email, now, invitedBy).changes === 1;
		db.query("DELETE FROM access_requests WHERE email = ?").run(email);
		return { email, added };
	})();
}

/** Removes an address from the invite list. A user who already joined keeps their account. */
export function removeInvite(db: Database, input: unknown): boolean {
	return (
		db.query("DELETE FROM invites WHERE email = ?").run(normalizeEmail(input))
			.changes === 1
	);
}

export function listInvites(db: Database): Invite[] {
	return (
		db
			.query(
				`SELECT i.email, i.created_at, u.id IS NOT NULL AS joined
				FROM invites i LEFT JOIN users u ON u.email = i.email ORDER BY i.created_at`,
			)
			.all() as { email: string; created_at: number; joined: number }[]
	).map((r) => ({
		email: r.email,
		createdAt: new Date(r.created_at).toISOString(),
		joined: r.joined === 1,
	}));
}

// --- access requests -----------------------------------------------------------------------

export type AccessRequest = {
	email: string;
	firstAt: string;
	lastAt: string;
	count: number;
};

/**
 * Records that an address that is not invited asked for access. Returns "new" for a first
 * request (the admins are notified), "repeat" for one already waiting, and "denied" for an
 * address an admin turned down (kept quiet).
 */
export function recordAccessRequest(
	db: Database,
	email: string,
	now = Date.now(),
): "new" | "repeat" | "denied" {
	return db.transaction(() => {
		const row = db
			.query("SELECT denied_at FROM access_requests WHERE email = ?")
			.get(email) as { denied_at: number | null } | null;
		if (!row) {
			db.query(
				"INSERT INTO access_requests (email, first_at, last_at) VALUES (?, ?, ?)",
			).run(email, now, now);
			return "new" as const;
		}
		db.query(
			"UPDATE access_requests SET last_at = ?, count = count + 1 WHERE email = ?",
		).run(now, email);
		return row.denied_at === null ? ("repeat" as const) : ("denied" as const);
	})();
}

/** Requests waiting for an admin (denied ones are not listed). */
export function listAccessRequests(db: Database): AccessRequest[] {
	return (
		db
			.query(
				"SELECT email, first_at, last_at, count FROM access_requests WHERE denied_at IS NULL ORDER BY first_at",
			)
			.all() as {
			email: string;
			first_at: number;
			last_at: number;
			count: number;
		}[]
	).map((r) => ({
		email: r.email,
		firstAt: new Date(r.first_at).toISOString(),
		lastAt: new Date(r.last_at).toISOString(),
		count: r.count,
	}));
}

/** Approve: the address goes on the invite list. False when nobody asked with it. */
export function approveAccessRequest(
	db: Database,
	input: unknown,
	approvedBy: number | null,
	now = Date.now(),
): boolean {
	const email = normalizeEmail(input);
	const waiting = db
		.query(
			"SELECT 1 FROM access_requests WHERE email = ? AND denied_at IS NULL",
		)
		.get(email);
	if (!waiting) return false;
	addInvite(db, email, approvedBy, now);
	return true;
}

/** Deny: the request disappears from the list; asking again stays quiet. */
export function denyAccessRequest(
	db: Database,
	input: unknown,
	now = Date.now(),
): boolean {
	return (
		db
			.query(
				"UPDATE access_requests SET denied_at = ? WHERE email = ? AND denied_at IS NULL",
			)
			.run(now, normalizeEmail(input)).changes === 1
	);
}

// --- one-time codes ------------------------------------------------------------------------

function newCode(): string {
	// Rejection sampling: uniform over 000000–999999.
	const buf = new Uint32Array(1);
	for (;;) {
		crypto.getRandomValues(buf);
		const v = buf[0] as number;
		if (v < 4_294_000_000) return String(v % 1_000_000).padStart(6, "0");
	}
}

function hashCode(salt: string, code: string): string {
	return sha256(`${salt}:${code}`);
}

/**
 * A new code for an address (and, for "verify", the user confirming it; null for sign-in).
 * Earlier unused codes for the same address, purpose and user stop working. Returns the plain
 * code, to be emailed.
 */
export function createEmailCode(
	db: Database,
	email: string,
	purpose: CodePurpose,
	userId: number | null,
	now = Date.now(),
): string {
	const code = newCode();
	const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
		"hex",
	);
	db.transaction(() => {
		db.query(
			"DELETE FROM email_codes WHERE (email = ? AND purpose = ? AND user_id IS ?) OR expires_at < ?",
		).run(email, purpose, userId, now - 86_400_000);
		db.query(
			`INSERT INTO email_codes (email, purpose, user_id, salt, code_hash, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			email,
			purpose,
			userId,
			salt,
			hashCode(salt, code),
			now,
			now + CODE_TTL_MS,
		);
	})();
	return code;
}

/**
 * Checks a code: single use, before it expires, at most MAX_CODE_ATTEMPTS tries (every try
 * counts, right or wrong), compared in constant time. A code belongs to its address, purpose and
 * user (null for sign-in). True uses it up.
 */
export function consumeEmailCode(
	db: Database,
	email: string,
	purpose: CodePurpose,
	input: unknown,
	userId: number | null,
	now = Date.now(),
): boolean {
	const code = typeof input === "string" ? input.replace(/\s/g, "") : "";
	if (!/^\d{6}$/.test(code)) {
		// A malformed code still costs an attempt, so it cannot be used to probe for free.
		db.query(
			`UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?
			AND user_id IS ? AND used_at IS NULL`,
		).run(email, purpose, userId);
		return false;
	}
	return db.transaction(() => {
		const row = db
			.query(
				`SELECT id, salt, code_hash, expires_at, attempts FROM email_codes
				WHERE email = ? AND purpose = ? AND user_id IS ? AND used_at IS NULL
				ORDER BY id DESC LIMIT 1`,
			)
			.get(email, purpose, userId) as {
			id: number;
			salt: string;
			code_hash: string;
			expires_at: number;
			attempts: number;
		} | null;
		if (!row || row.expires_at < now || row.attempts >= MAX_CODE_ATTEMPTS)
			return false;
		db.query("UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?").run(
			row.id,
		);
		const a = Buffer.from(hashCode(row.salt, code), "hex");
		const b = Buffer.from(row.code_hash, "hex");
		const match = a.length === b.length && timingSafeEqual(a, b);
		if (!match) return false;
		db.query("UPDATE email_codes SET used_at = ? WHERE id = ?").run(
			now,
			row.id,
		);
		return true;
	})();
}

/** The user (active or not) whose sign-in address this is, if any. */
export function userIdByEmail(db: Database, email: string): number | null {
	return (
		(
			db.query("SELECT id FROM users WHERE email = ?").get(email) as {
				id: number;
			} | null
		)?.id ?? null
	);
}

/**
 * A free user name from an address's local part ("anna.b@…" → "anna.b"), for an account the
 * first sign-in creates. The person picks their own name in the onboarding.
 */
export function nameFromEmail(db: Database, email: string): string {
	const base =
		(email.split("@")[0] ?? "")
			.replace(/[^\p{L}\p{N}._-]/gu, "")
			.replace(/^[._-]+/, "")
			.slice(0, 24) || "user";
	const taken = (n: string) =>
		Boolean(
			db.query("SELECT 1 FROM users WHERE name = ? COLLATE NOCASE").get(n),
		);
	if (!taken(base)) return base;
	for (let i = 2; i < 1000; i++) {
		const n = `${base}-${i}`;
		if (!taken(n)) return n;
	}
	return `user-${crypto.randomUUID().slice(0, 8)}`;
}

/** Sets (or with null clears) a user's sign-in address. */
export function setUserEmail(
	db: Database,
	userId: number,
	email: string | null,
): void {
	if (email !== null) {
		const other = userIdByEmail(db, email);
		if (other !== null && other !== userId)
			throw new EmailError("That address cannot be used.", 409);
	}
	db.query("UPDATE users SET email = ? WHERE id = ?").run(email, userId);
}
