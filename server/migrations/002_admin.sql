-- Admin devices may connect accounts and apps. The oldest active device becomes the admin; a new
-- device becomes one when no active admin is left, or when its pairing code says so.
ALTER TABLE devices ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pairing_codes ADD COLUMN admin INTEGER NOT NULL DEFAULT 0;
UPDATE devices SET is_admin = 1 WHERE id = (
	SELECT id FROM devices WHERE revoked_at IS NULL ORDER BY created_at LIMIT 1
);
