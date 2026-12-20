-- Sign-ins that finish in another browser context (a home-screen web app's sign-in sheet, the
-- native app's authentication session): the callback holds the code, encrypted, until the user
-- confirms on a page that names the app and the Springbud user. The starting device polls the
-- flow by its public id; finished flows are kept for an hour so it can read how they ended.
ALTER TABLE oauth_flows ADD COLUMN flow_id TEXT;
ALTER TABLE oauth_flows ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE oauth_flows ADD COLUMN return_mode TEXT NOT NULL DEFAULT 'web';
ALTER TABLE oauth_flows ADD COLUMN match_code TEXT;
ALTER TABLE oauth_flows ADD COLUMN confirm_hash TEXT;
ALTER TABLE oauth_flows ADD COLUMN code_enc TEXT;
ALTER TABLE oauth_flows ADD COLUMN error TEXT;
CREATE UNIQUE INDEX oauth_flows_flow_id ON oauth_flows (flow_id);
