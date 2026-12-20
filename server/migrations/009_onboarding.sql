-- The guided setup in the web recorder: each user's language and how far they got, kept on the
-- server so it can be resumed on any device. onboarded_at is set when they finish it (skipping
-- steps counts); until then the web recorder opens on the guide.
ALTER TABLE users ADD COLUMN language TEXT;
ALTER TABLE users ADD COLUMN onboarding_step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN onboarded_at INTEGER;
