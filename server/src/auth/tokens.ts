import type { Database } from "bun:sqlite";
import { getUser, type User } from "../users/store.ts";

// Crockford base32 without I, L, O, U: easy to read aloud and type on a phone.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function base64url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

/** A new device token: `sb_` + 256 random bits. Shown to the device once, stored hashed. */
export function newDeviceToken(): string {
	return `sb_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** An 8-character pairing code (40 bits), e.g. "7KQ2-M9XD". */
export function newPairingCode(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	let code = "";
	for (const b of bytes) code += CODE_ALPHABET[b & 31];
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Normalises what a person typed: case, spaces, dashes and look-alike letters. */
export function normalizePairingCode(input: string): string {
	return input
		.toUpperCase()
		.replace(/[\s-]/g, "")
		.replace(/O/g, "0")
		.replace(/[IL]/g, "1");
}

export type Device = {
	id: string;
	/** The user this device belongs to (exactly one). */
	user_id: number;
	name: string;
	created_at: number;
	last_seen_at: number | null;
	revoked_at: number | null;
};

/** An authenticated request: the device and its (active) user. */
export type Session = { device: Device; user: User };

const DEVICE_COLS = "id, user_id, name, created_at, last_seen_at, revoked_at";

/** Creates a single-use pairing code for a user, valid for `ttlMinutes`. Returns the plain code. */
export function createPairingCode(
	db: Database,
	userId: number,
	name: string,
	ttlMinutes: number,
	now = Date.now(),
): { code: string; expiresAt: number } {
	const user = getUser(db, userId);
	if (!user || user.disabled_at !== null)
		throw new Error("No such active user.");
	const code = newPairingCode();
	const expiresAt = now + ttlMinutes * 60_000;
	db.query(
		"INSERT INTO pairing_codes (code_hash, user_id, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
	).run(
		sha256(normalizePairingCode(code)),
		userId,
		name.slice(0, 64),
		now,
		expiresAt,
	);
	db.query(
		"DELETE FROM pairing_codes WHERE expires_at < ? AND used_at IS NULL",
	).run(now - 86_400_000);
	return { code, expiresAt };
}

/**
 * Exchanges a pairing code for a device token. Returns null for unknown, used or expired codes
 * and for codes of a disabled or deleted user (the caller counts that as an auth failure). The
 * device belongs to the code's user.
 */
export function redeemPairingCode(
	db: Database,
	code: string,
	deviceName: string | undefined,
	now = Date.now(),
): { token: string; device: Device; user: User } | null {
	const hash = sha256(normalizePairingCode(code));
	return db.transaction(() => {
		const row = db
			.query(
				"SELECT name, expires_at, user_id FROM pairing_codes WHERE code_hash = ? AND used_at IS NULL",
			)
			.get(hash) as {
			name: string;
			expires_at: number;
			user_id: number;
		} | null;
		if (!row || row.expires_at < now) return null;
		const user = getUser(db, row.user_id);
		if (!user || user.disabled_at !== null) return null;
		const { token, device } = createDevice(
			db,
			user.id,
			deviceName?.trim() || row.name,
			now,
		);
		db.query(
			"UPDATE pairing_codes SET used_at = ?, device_id = ? WHERE code_hash = ?",
		).run(now, device.id, hash);
		return { token, device, user };
	})();
}

/**
 * A new device and its token for a user: pairing, and a companion (an Apple Watch paired through
 * its iPhone). The name is trimmed and cut to 64 characters; the token is stored hashed.
 */
export function createDevice(
	db: Database,
	userId: number,
	name: string,
	now = Date.now(),
): { token: string; device: Device } {
	const token = newDeviceToken();
	const device: Device = {
		id: crypto.randomUUID(),
		user_id: userId,
		name: name.trim().slice(0, 64),
		created_at: now,
		last_seen_at: null,
		revoked_at: null,
	};
	db.query(
		"INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
	).run(device.id, userId, device.name, sha256(token), now);
	return { token, device };
}

export type PushToken = {
	/** The APNs device token, lowercase hex. */
	token: string;
	environment: "development" | "production";
	/** The app's bundle id (the APNs topic). */
	topic: string;
};

/**
 * Stores (or with null clears) the APNs token of one of a user's devices. A token belongs to one
 * app install, so any other device row holding it (an earlier pairing of the same install) loses
 * it. Returns false when the device is not the user's or is revoked.
 */
export function setPushToken(
	db: Database,
	userId: number,
	deviceId: string,
	push: PushToken | null,
	now = Date.now(),
): boolean {
	return db.transaction(() => {
		if (push) {
			db.query(
				`UPDATE devices SET push_token = NULL, push_environment = NULL, push_topic = NULL,
					push_updated_at = NULL WHERE push_token = ? AND id != ?`,
			).run(push.token, deviceId);
		}
		return (
			db
				.query(
					`UPDATE devices SET push_token = ?, push_environment = ?, push_topic = ?, push_updated_at = ?
					WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
				)
				.run(
					push?.token ?? null,
					push?.environment ?? null,
					push?.topic ?? null,
					push ? now : null,
					deviceId,
					userId,
				).changes === 1
		);
	})();
}

/**
 * The active device and user for a bearer token, or null (unknown or revoked token, disabled or
 * deleted user). Updates last_seen at most once a minute.
 */
export function authenticate(
	db: Database,
	token: string,
	now = Date.now(),
): Session | null {
	if (!token.startsWith("sb_") || token.length > 100) return null;
	const device = db
		.query(`SELECT ${DEVICE_COLS} FROM devices WHERE token_hash = ?`)
		.get(sha256(token)) as Device | null;
	if (!device || device.revoked_at !== null) return null;
	const user = getUser(db, device.user_id);
	if (!user || user.disabled_at !== null) return null;
	if (!device.last_seen_at || now - device.last_seen_at > 60_000) {
		db.query("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(
			now,
			device.id,
		);
		device.last_seen_at = now;
	}
	return { device, user };
}

/** Devices of one user, or of everyone (null: the admin CLI). */
export function listDevices(db: Database, userId: number | null): Device[] {
	return (
		userId === null
			? db.query(`SELECT ${DEVICE_COLS} FROM devices ORDER BY created_at`).all()
			: db
					.query(
						`SELECT ${DEVICE_COLS} FROM devices WHERE user_id = ? ORDER BY created_at`,
					)
					.all(userId)
	) as Device[];
}

/**
 * Revokes by full id or a unique id prefix (≥ 6 chars), among one user's devices (or everyone's
 * with null). Returns the revoked device or null.
 */
export function revokeDevice(
	db: Database,
	idOrPrefix: string,
	userId: number | null,
	now = Date.now(),
): Device | null {
	if (idOrPrefix.length < 6) return null;
	const prefix = idOrPrefix.replace(/[%_]/g, "");
	const matches = (
		userId === null
			? db
					.query(
						`SELECT ${DEVICE_COLS} FROM devices WHERE id LIKE ? || '%' AND revoked_at IS NULL`,
					)
					.all(prefix)
			: db
					.query(
						`SELECT ${DEVICE_COLS} FROM devices WHERE id LIKE ? || '%' AND revoked_at IS NULL AND user_id = ?`,
					)
					.all(prefix, userId)
	) as Device[];
	if (matches.length !== 1) return null;
	const device = matches[0] as Device;
	db.query("UPDATE devices SET revoked_at = ? WHERE id = ?").run(
		now,
		device.id,
	);
	return { ...device, revoked_at: now };
}
