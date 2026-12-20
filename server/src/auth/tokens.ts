import type { Database } from "bun:sqlite";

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
	name: string;
	created_at: number;
	last_seen_at: number | null;
	revoked_at: number | null;
};

/** Creates a single-use pairing code valid for `ttlMinutes`. Returns the plain code. */
export function createPairingCode(
	db: Database,
	name: string,
	ttlMinutes: number,
	now = Date.now(),
): { code: string; expiresAt: number } {
	const code = newPairingCode();
	const expiresAt = now + ttlMinutes * 60_000;
	db.query(
		"INSERT INTO pairing_codes (code_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?)",
	).run(sha256(normalizePairingCode(code)), name.slice(0, 64), now, expiresAt);
	db.query(
		"DELETE FROM pairing_codes WHERE expires_at < ? AND used_at IS NULL",
	).run(now - 86_400_000);
	return { code, expiresAt };
}

/**
 * Exchanges a pairing code for a device token. Returns null for unknown, used or expired codes
 * (the caller counts that as an auth failure).
 */
export function redeemPairingCode(
	db: Database,
	code: string,
	deviceName: string | undefined,
	now = Date.now(),
): { token: string; device: Device } | null {
	const hash = sha256(normalizePairingCode(code));
	return db.transaction(() => {
		const row = db
			.query(
				"SELECT name, expires_at FROM pairing_codes WHERE code_hash = ? AND used_at IS NULL",
			)
			.get(hash) as { name: string; expires_at: number } | null;
		if (!row || row.expires_at < now) return null;
		const token = newDeviceToken();
		const device: Device = {
			id: crypto.randomUUID(),
			name: (deviceName?.trim() || row.name).slice(0, 64),
			created_at: now,
			last_seen_at: null,
			revoked_at: null,
		};
		db.query(
			"INSERT INTO devices (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)",
		).run(device.id, device.name, sha256(token), now);
		db.query(
			"UPDATE pairing_codes SET used_at = ?, device_id = ? WHERE code_hash = ?",
		).run(now, device.id, hash);
		return { token, device };
	})();
}

/** The active device for a bearer token, or null. Updates last_seen at most once a minute. */
export function authenticate(
	db: Database,
	token: string,
	now = Date.now(),
): Device | null {
	if (!token.startsWith("sb_") || token.length > 100) return null;
	const device = db
		.query(
			"SELECT id, name, created_at, last_seen_at, revoked_at FROM devices WHERE token_hash = ?",
		)
		.get(sha256(token)) as Device | null;
	if (!device || device.revoked_at !== null) return null;
	if (!device.last_seen_at || now - device.last_seen_at > 60_000) {
		db.query("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(
			now,
			device.id,
		);
		device.last_seen_at = now;
	}
	return device;
}

export function listDevices(db: Database): Device[] {
	return db
		.query(
			"SELECT id, name, created_at, last_seen_at, revoked_at FROM devices ORDER BY created_at",
		)
		.all() as Device[];
}

/** Revokes by full id or a unique id prefix (≥ 6 chars). Returns the revoked device or null. */
export function revokeDevice(
	db: Database,
	idOrPrefix: string,
	now = Date.now(),
): Device | null {
	if (idOrPrefix.length < 6) return null;
	const matches = db
		.query(
			"SELECT id, name, created_at, last_seen_at, revoked_at FROM devices WHERE id LIKE ? || '%' AND revoked_at IS NULL",
		)
		.all(idOrPrefix.replace(/[%_]/g, "")) as Device[];
	if (matches.length !== 1) return null;
	const device = matches[0] as Device;
	db.query("UPDATE devices SET revoked_at = ? WHERE id = ?").run(
		now,
		device.id,
	);
	return { ...device, revoked_at: now };
}
