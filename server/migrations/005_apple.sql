-- Idempotency keys are per user, not per device: an Apple Watch may upload a recording itself and,
-- when that times out, its iPhone relay the same recording with the same key. The lookup now
-- ignores the device, so it gets this index. The old UNIQUE (device_id, idempotency_key) stays:
-- dropping it means rebuilding the notes table, and existing databases may already hold the same
-- key on two devices of one user, which a UNIQUE (user_id, idempotency_key) index would refuse.
-- One note per key and user is kept by notes/store.ts, which looks up and inserts in one
-- transaction in the one server process.
CREATE INDEX notes_user_idempotency ON notes (user_id, idempotency_key);

-- An APNs device token per device, reserved for push notifications from the Apple apps (nothing
-- sends them yet). All NULL when the device has none.
ALTER TABLE devices ADD COLUMN push_token TEXT;
ALTER TABLE devices ADD COLUMN push_environment TEXT;
ALTER TABLE devices ADD COLUMN push_topic TEXT;
ALTER TABLE devices ADD COLUMN push_updated_at INTEGER;
