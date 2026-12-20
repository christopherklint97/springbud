// Household members: one row per person. Everything a user owns (devices, notes, conversations,
// settings, connected apps, usage) carries their user_id; UserData (data.ts) is the one place
// that reads and writes it scoped to a user.
import type { Database } from "bun:sqlite";

export type User = {
	id: number;
	name: string;
	/** 1 for admins: they manage users. Per user, not per device. */
	is_admin: number;
	/** The uid of the user's agent account (sb-u<id>), fixed at creation. */
	unix_uid: number;
	created_at: number;
	disabled_at: number | null;
	daily_note_limit: number | null;
	daily_spend_limit_usd: number | null;
	ntfy_url: string | null;
	/** The address the user signs in with (normalised), or null. */
	email: string | null;
	/** "sv" or "en", chosen in the setup guide; null: not chosen. */
	language: string | null;
	/** The setup guide's current step (0-based), and when it was finished. */
	onboarding_step: number;
	onboarded_at: number | null;
};

export const ONBOARDING_STEPS = 6;

/**
 * The user's own profile and setup guide: language ("sv"/"en"), the step they are on, and done
 * (finished; false opens the guide again).
 */
export function setUserProfile(
	db: Database,
	id: number,
	p: { language?: unknown; step?: unknown; done?: unknown },
	now = Date.now(),
): User {
	const user = getUser(db, id);
	if (!user) throw new UserError("No such user.", 404);
	if (p.language !== undefined && p.language !== "sv" && p.language !== "en")
		throw new UserError('language: "sv" or "en"');
	if (
		p.step !== undefined &&
		!(
			typeof p.step === "number" &&
			Number.isInteger(p.step) &&
			p.step >= 0 &&
			p.step < ONBOARDING_STEPS
		)
	)
		throw new UserError(`onboardingStep: 0–${ONBOARDING_STEPS - 1}`);
	if (p.done !== undefined && typeof p.done !== "boolean")
		throw new UserError("onboardingDone: true or false");
	db.query(
		"UPDATE users SET language = ?, onboarding_step = ?, onboarded_at = ? WHERE id = ?",
	).run(
		(p.language as string | undefined) ?? user.language,
		(p.step as number | undefined) ?? user.onboarding_step,
		p.done === undefined
			? user.onboarded_at
			: p.done
				? (user.onboarded_at ?? now)
				: null,
		id,
	);
	return getUser(db, id) as User;
}

/** Uids of the agent accounts: UID_BASE + user id, inside the range springbud-account accepts. */
export const UID_BASE = 20000;
export const MAX_USER_ID = 9999;

export class UserError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

/** The Unix account a user's agent CLIs run as. */
export function accountName(userId: number): string {
	return `sb-u${userId}`;
}

// Letters (Swedish included), digits, spaces, dots, dashes, underscores; 1–32 characters.
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,31}$/u;

export function validUserName(name: unknown): name is string {
	return typeof name === "string" && NAME_RE.test(name) && name.trim() === name;
}

export function getUser(db: Database, id: number): User | null {
	return db.query("SELECT * FROM users WHERE id = ?").get(id) as User | null;
}

export function listUsers(db: Database): User[] {
	return db.query("SELECT * FROM users ORDER BY id").all() as User[];
}

/** A user by id ("2", "u2", "sb-u2") or by name (case-insensitive). */
export function findUser(db: Database, ref: string): User | null {
	const m = ref.trim().match(/^(?:sb-)?u?(\d{1,4})$/i);
	if (m) {
		const byId = getUser(db, Number(m[1]));
		if (byId) return byId;
	}
	return db
		.query("SELECT * FROM users WHERE name = ? COLLATE NOCASE")
		.get(ref.trim()) as User | null;
}

export function createUser(
	db: Database,
	name: string,
	opts: { admin?: boolean; now?: number; email?: string } = {},
): User {
	if (!validUserName(name))
		throw new UserError(
			"A name is 1–32 letters, digits, spaces, dots, dashes or underscores.",
		);
	return db.transaction(() => {
		if (findUserByName(db, name))
			throw new UserError(`There is already a user called ${name}.`, 409);
		// AUTOINCREMENT never reuses an id, so the uid of a deleted user is never handed out again.
		const seq =
			(
				db
					.query("SELECT seq FROM sqlite_sequence WHERE name = 'users'")
					.get() as { seq: number } | null
			)?.seq ?? 0;
		const max =
			(db.query("SELECT MAX(id) AS m FROM users").get() as { m: number | null })
				.m ?? 0;
		const id = Math.max(seq, max) + 1;
		if (id > MAX_USER_ID) throw new UserError("No more user ids left.", 409);
		db.query(
			"INSERT INTO users (id, name, is_admin, unix_uid, created_at, email) VALUES (?, ?, ?, ?, ?, ?)",
		).run(
			id,
			name,
			opts.admin ? 1 : 0,
			UID_BASE + id,
			opts.now ?? Date.now(),
			opts.email ?? null,
		);
		return getUser(db, id) as User;
	})();
}

function findUserByName(db: Database, name: string): User | null {
	return db
		.query("SELECT * FROM users WHERE name = ? COLLATE NOCASE")
		.get(name) as User | null;
}

export function renameUser(db: Database, id: number, name: string): User {
	if (!validUserName(name))
		throw new UserError(
			"A name is 1–32 letters, digits, spaces, dots, dashes or underscores.",
		);
	const other = findUserByName(db, name);
	if (other && other.id !== id)
		throw new UserError(`There is already a user called ${name}.`, 409);
	if (!db.query("UPDATE users SET name = ? WHERE id = ?").run(name, id).changes)
		throw new UserError("No such user.", 404);
	return getUser(db, id) as User;
}

function activeAdmins(db: Database): number {
	return (
		db
			.query(
				"SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled_at IS NULL",
			)
			.get() as { n: number }
	).n;
}

/** Throws when the change would leave no active admin. */
function keepAnAdmin(db: Database, user: User): void {
	if (user.is_admin && !user.disabled_at && activeAdmins(db) <= 1)
		throw new UserError("At least one active admin has to stay.", 409);
}

export function setUserAdmin(db: Database, id: number, admin: boolean): User {
	return db.transaction(() => {
		const user = getUser(db, id);
		if (!user) throw new UserError("No such user.", 404);
		if (!admin) keepAnAdmin(db, user);
		db.query("UPDATE users SET is_admin = ? WHERE id = ?").run(
			admin ? 1 : 0,
			id,
		);
		return getUser(db, id) as User;
	})();
}

/** A disabled user's devices stop working and their queued notes are not processed. */
export function setUserDisabled(
	db: Database,
	id: number,
	disabled: boolean,
	now = Date.now(),
): User {
	return db.transaction(() => {
		const user = getUser(db, id);
		if (!user) throw new UserError("No such user.", 404);
		if (disabled) keepAnAdmin(db, user);
		db.query("UPDATE users SET disabled_at = ? WHERE id = ?").run(
			disabled ? (user.disabled_at ?? now) : null,
			id,
		);
		return getUser(db, id) as User;
	})();
}

/** Where a bare ntfy topic name goes when the installation has no NTFY_URL of its own. */
export const NTFY_DEFAULT_SERVER = "https://ntfy.sh";

function privateIpv4(host: string): boolean {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!m) return false;
	const [a, b] = [Number(m[1]), Number(m[2])];
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

/**
 * A user's ntfy target from what they typed: a full https URL of a topic (https://ntfy.sh/abc or
 * a self-hosted server), or a bare topic name, which goes to the installation's ntfy server (the
 * one in NTFY_URL, else ntfy.sh). Empty means no notifications. The server posts to this URL, so
 * it must be https, carry no credentials, and not point at loopback or private addresses.
 */
export function normalizeNtfyUrl(
	input: string | null,
	server: string = NTFY_DEFAULT_SERVER,
): string | null {
	const v = (input ?? "").trim();
	if (!v) return null;
	if (v.length > 300) throw new UserError("The ntfy topic is too long.");
	if (/^[A-Za-z0-9_-]{1,64}$/.test(v)) {
		let origin = NTFY_DEFAULT_SERVER;
		try {
			const u = new URL(server);
			if (u.protocol === "https:") origin = u.origin;
		} catch {}
		return `${origin}/${v}`;
	}
	let url: URL;
	try {
		url = new URL(v);
	} catch {
		throw new UserError(
			"Enter an ntfy topic name or an https:// URL of a topic.",
		);
	}
	if (url.protocol !== "https:")
		throw new UserError("The ntfy URL must start with https://.");
	if (url.username || url.password)
		throw new UserError(
			"The ntfy URL must not contain a user name or password.",
		);
	const host = url.hostname.toLowerCase();
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.startsWith("[") ||
		privateIpv4(host)
	)
		throw new UserError("The ntfy URL must point to a public server.");
	if (url.pathname.length < 2 || url.search || url.hash)
		throw new UserError(
			"The ntfy URL must end with a topic, e.g. https://ntfy.sh/my-topic.",
		);
	return `${url.origin}${url.pathname}`;
}

/**
 * NTFY_URL from the environment becomes the first user's own setting, once: from then on they
 * change or clear it in the settings like everyone else. If NTFY_URL later changes and the user
 * kept the copied value, the new value replaces it.
 */
export function adoptEnvNtfyUrl(db: Database, envUrl: string): boolean {
	const url = envUrl.trim();
	if (!url) return false;
	const row = db
		.query("SELECT value FROM settings WHERE key = 'ntfy_url_from_env'")
		.get() as { value: string } | null;
	if (row?.value === url) return false;
	const first = getUser(db, 1);
	if (!first) return false;
	const untouched =
		first.ntfy_url === null || (row !== null && first.ntfy_url === row.value);
	db.transaction(() => {
		if (untouched)
			db.query("UPDATE users SET ntfy_url = ? WHERE id = 1").run(url);
		db.query(
			"INSERT INTO settings (key, value) VALUES ('ntfy_url_from_env', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
		).run(url);
	})();
	return untouched;
}

/** Per-user caps: a number overrides the default, null goes back to it, 0 means no cap. */
export function setUserLimits(
	db: Database,
	id: number,
	limits: {
		dailyNotes?: number | null;
		dailySpendUsd?: number | null;
		ntfyUrl?: string | null;
	},
	/** The installation's ntfy server (NTFY_URL), for bare topic names. */
	ntfyServer?: string,
): User {
	const user = getUser(db, id);
	if (!user) throw new UserError("No such user.", 404);
	const notes =
		limits.dailyNotes === undefined ? user.daily_note_limit : limits.dailyNotes;
	const spend =
		limits.dailySpendUsd === undefined
			? user.daily_spend_limit_usd
			: limits.dailySpendUsd;
	const ntfy =
		limits.ntfyUrl === undefined
			? user.ntfy_url
			: normalizeNtfyUrl(limits.ntfyUrl, ntfyServer);
	if (notes !== null && !(Number.isInteger(notes) && notes >= 0))
		throw new UserError("The daily note limit is a whole number ≥ 0.");
	if (spend !== null && !(Number.isFinite(spend) && spend >= 0))
		throw new UserError("The daily spend limit is a number ≥ 0.");
	db.query(
		"UPDATE users SET daily_note_limit = ?, daily_spend_limit_usd = ?, ntfy_url = ? WHERE id = ?",
	).run(notes, spend, ntfy, id);
	return getUser(db, id) as User;
}

/**
 * Deletes a user and everything they own in the database (devices, pairing codes, notes,
 * conversations, settings, usage, connected apps with their encrypted tokens, sign-ins in
 * progress). Returns the audio files to delete. The agent account and its files are removed by
 * the caller (UnixAccounts.remove).
 */
export function deleteUserRows(
	db: Database,
	id: number,
): { user: User; audio: string[] } {
	return db.transaction(() => {
		const user = getUser(db, id);
		if (!user) throw new UserError("No such user.", 404);
		if (user.is_admin && activeAdmins(db) <= 1 && !user.disabled_at)
			throw new UserError("At least one active admin has to stay.", 409);
		const audio = (
			db
				.query(
					"SELECT audio_path FROM notes WHERE user_id = ? AND audio_path IS NOT NULL",
				)
				.all(id) as { audio_path: string }[]
		).map((r) => r.audio_path);
		// Explicit, child tables first; the foreign keys cascade the same way as a backstop.
		for (const table of [
			"oauth_flows",
			"app_permissions",
			"apps",
			"notes",
			"pairing_codes",
			"devices",
			"conversations",
			"user_settings",
			"usage_daily",
			"mcp_overrides",
			"email_codes",
		])
			db.query(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
		// Their invite goes too: a deleted person does not get back in with it.
		if (user.email)
			db.query("DELETE FROM invites WHERE email = ?").run(user.email);
		db.query("DELETE FROM users WHERE id = ?").run(id);
		return { user, audio };
	})();
}

/** What the admin API shows about a user: no notes, transcripts or secrets. */
export function userView(u: User) {
	return {
		id: u.id,
		name: u.name,
		isAdmin: u.is_admin === 1,
		disabled: u.disabled_at !== null,
		account: accountName(u.id),
		uid: u.unix_uid,
		createdAt: new Date(u.created_at).toISOString(),
		limits: {
			dailyNotes: u.daily_note_limit,
			dailySpendUsd: u.daily_spend_limit_usd,
		},
		ntfy: u.ntfy_url !== null,
		email: u.email,
	};
}
