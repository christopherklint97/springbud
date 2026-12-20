import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { authenticate, sha256 } from "../src/auth/tokens.ts";
import { migrate, openDb } from "../src/db.ts";
import { getByIdempotencyKey } from "../src/notes/store.ts";
import { getUser } from "../src/users/store.ts";
import { tempDir } from "./helpers.ts";

const T0 = Date.parse("2026-12-01T10:00:00Z");
/** The newest migration's number: later migrations keep these upgrade tests valid. */
const LATEST = Number(
	readdirSync(join(import.meta.dir, "..", "migrations"))
		.filter((f) => /^\d{3}_.+\.sql$/.test(f))
		.sort()
		.at(-1)
		?.slice(0, 3),
);
const ADMIN_TOKEN = `sb_${"a".repeat(43)}`;
const PHONE_TOKEN = `sb_${"b".repeat(43)}`;

/** A database as a single-user installation left it (schema version 3), with some data. */
function singleUserFixture(): string {
	const dir = tempDir("springbud-migration-");
	const path = join(dir, "springbud.db");
	const db = new Database(path, { create: true, strict: true });
	db.exec("PRAGMA foreign_keys = ON");
	expect(migrate(db, 3)).toBe(3);
	const dev = db.query(
		"INSERT INTO devices (id, name, token_hash, created_at, is_admin) VALUES (?, ?, ?, ?, ?)",
	);
	dev.run(
		"11111111-1111-4111-8111-111111111111",
		"Mac",
		sha256(ADMIN_TOKEN),
		T0,
		1,
	);
	dev.run(
		"22222222-2222-4222-8222-222222222222",
		"iPhone",
		sha256(PHONE_TOKEN),
		T0 + 1,
		0,
	);
	db.query(
		"INSERT INTO pairing_codes (code_hash, name, created_at, expires_at) VALUES ('h', 'Watch', ?, ?)",
	).run(T0, T0 + 600_000);
	const note = db.query(
		"INSERT INTO notes (id, device_id, idempotency_key, status, created_at, updated_at, transcript) VALUES (?, ?, ?, 'done', ?, ?, ?)",
	);
	note.run(
		"n-1",
		"11111111-1111-4111-8111-111111111111",
		"key-1",
		T0,
		T0,
		"Hej",
	);
	note.run(
		"n-2",
		"22222222-2222-4222-8222-222222222222",
		"key-2",
		T0,
		T0,
		"Hallå",
	);
	db.query(
		"INSERT INTO conversations (target_id, conv_key, session_ref, created_at, last_used_at) VALUES ('claude_code', 'single', 'sess-1', ?, ?)",
	).run(T0, T0);
	db.query(
		"INSERT INTO settings (key, value) VALUES ('mode:claude_code', 'daily')",
	).run();
	db.query("INSERT INTO settings (key, value) VALUES ('other', 'kept')").run();
	db.query(
		"INSERT INTO apps (id, name, url, auth, status, tokens_enc, created_at, updated_at) VALUES ('familjen', 'Familjen', 'https://mcp.example/mcp', 'oauth', 'connected', 'sealed', ?, ?)",
	).run(T0, T0);
	db.query(
		"INSERT INTO app_permissions (app_id, consumer, tools) VALUES ('familjen', 'router', '[\"*\"]')",
	).run();
	db.query(
		"INSERT INTO oauth_flows (state_hash, app_id, verifier_enc, created_at, expires_at) VALUES ('s', 'familjen', 'v', ?, ?)",
	).run(T0, T0 + 600_000);
	db.close();
	return path;
}

describe("migration to users (004)", () => {
	test("a single-user database becomes user 1's, and its device tokens keep working", () => {
		const path = singleUserFixture();
		const db = openDb(path);
		expect(
			(db.query("PRAGMA user_version").get() as { user_version: number })
				.user_version,
		).toBe(LATEST);

		const owner = getUser(db, 1);
		expect(owner).toMatchObject({ id: 1, is_admin: 1, unix_uid: 20001 });
		expect(db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });

		for (const table of [
			"devices",
			"pairing_codes",
			"notes",
			"conversations",
			"apps",
			"app_permissions",
		]) {
			const rows = db.query(`SELECT user_id FROM ${table}`).all() as {
				user_id: number;
			}[];
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.every((r) => r.user_id === 1)).toBe(true);
		}

		// Both devices (admin and not) still authenticate, as user 1, an admin.
		for (const token of [ADMIN_TOKEN, PHONE_TOKEN]) {
			const s = authenticate(db, token, T0 + 1000);
			expect(s?.user.id).toBe(1);
			expect(s?.user.is_admin).toBe(1);
		}

		expect(db.query("SELECT session_ref FROM conversations").get()).toEqual({
			session_ref: "sess-1",
		});
		expect(db.query("SELECT * FROM user_settings").all()).toEqual([
			{ user_id: 1, key: "mode:claude_code", value: "daily" },
		]);
		expect(db.query("SELECT key FROM settings").all()).toEqual([
			{ key: "other" },
		]);
		// Tokens sealed before users exist are marked for re-sealing; the stored bytes are unchanged.
		expect(db.query("SELECT aad, tokens_enc FROM apps").get()).toEqual({
			aad: 1,
			tokens_enc: "sealed",
		});
		// Sign-ins in progress are dropped: they were not bound to a browser.
		expect(db.query("SELECT COUNT(*) AS n FROM oauth_flows").get()).toEqual({
			n: 0,
		});
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

		// Rows without a user are refused from now on.
		expect(() =>
			db
				.query(
					"INSERT INTO devices (id, name, token_hash, created_at) VALUES ('x', 'x', 'x', 0)",
				)
				.run(),
		).toThrow("user_id is required");

		// A copy was taken first, readable by the owner only.
		const backups = readdirSync(join(path, "..", "backups"));
		expect(backups).toHaveLength(1);
		expect(backups[0]).toMatch(/^pre-migrate-v3-\d{8}T\d{6}\.db$/);
		const copy = join(path, "..", "backups", backups[0] as string);
		expect(statSync(copy).mode & 0o777).toBe(0o600);
		const old = new Database(copy, { readonly: true });
		expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
		expect(old.query("SELECT COUNT(*) AS n FROM notes").get()).toEqual({
			n: 2,
		});
		old.close();
		db.close();

		// Opening again changes nothing and takes no new copy.
		const again = openDb(path);
		expect(again.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({
			n: 1,
		});
		expect(again.query("SELECT COUNT(*) AS n FROM notes").get()).toEqual({
			n: 2,
		});
		expect(readdirSync(join(path, "..", "backups"))).toHaveLength(1);
		again.close();
	});

	test("a new database starts with user 1 and takes no backup", () => {
		const dir = tempDir("springbud-migration-");
		const db = openDb(join(dir, "springbud.db"));
		expect(getUser(db, 1)?.unix_uid).toBe(20001);
		expect(readdirSync(dir).includes("backups")).toBe(false);
		db.close();
	});
});

describe("idempotency keys per user (005)", () => {
	test("a key already on two devices of one user does not stop the migration", () => {
		const dir = tempDir("springbud-migration-");
		const path = join(dir, "springbud.db");
		const old = new Database(path, { create: true, strict: true });
		old.exec("PRAGMA foreign_keys = ON");
		expect(migrate(old, 4)).toBe(4);
		const dev = old.query(
			"INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, 1, ?, ?, ?)",
		);
		dev.run("dev-watch", "Watch", sha256(ADMIN_TOKEN), T0);
		dev.run("dev-phone", "iPhone", sha256(PHONE_TOKEN), T0);
		const note = old.query(
			"INSERT INTO notes (id, user_id, device_id, idempotency_key, status, created_at, updated_at) VALUES (?, 1, ?, 'same-key', 'done', ?, ?)",
		);
		note.run("n-phone", "dev-phone", T0 + 5, T0 + 5);
		note.run("n-watch", "dev-watch", T0, T0);
		old.close();

		const db = openDb(path);
		expect(db.query("PRAGMA user_version").get()).toEqual({
			user_version: LATEST,
		});
		expect(db.query("SELECT COUNT(*) AS n FROM notes").get()).toEqual({
			n: 2,
		});
		// The oldest of the two answers a retry.
		expect(getByIdempotencyKey(db, 1, "same-key")?.id).toBe("n-watch");
		expect(
			db
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'notes_user_idempotency'",
				)
				.get(),
		).toEqual({ name: "notes_user_idempotency" });
		expect(db.query("SELECT push_token FROM devices").all()).toEqual([
			{ push_token: null },
			{ push_token: null },
		]);
		db.close();
	});
});

describe("migration to confirmable sign-ins (006)", () => {
	test("a sign-in in progress keeps working as a pending web sign-in", () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("PRAGMA foreign_keys = ON");
		expect(migrate(db, 5)).toBe(5);
		// 004 creates user 1.
		db.query(
			"INSERT INTO apps (user_id, id, name, url, auth, status, created_at, updated_at) VALUES (1, 'familjen', 'Familjen', 'https://mcp.example/mcp', 'oauth', 'pending', ?, ?)",
		).run(T0, T0);
		db.query(
			"INSERT INTO oauth_flows (state_hash, user_id, app_id, device_id, browser_hash, verifier_enc, created_at, expires_at) VALUES ('s', 1, 'familjen', 'd', 'b', 'v', ?, ?)",
		).run(T0, T0 + 600_000);
		migrate(db);
		expect(
			db
				.query(
					"SELECT flow_id, status, return_mode, match_code, confirm_hash, code_enc, error FROM oauth_flows",
				)
				.get(),
		).toEqual({
			flow_id: null,
			status: "pending",
			return_mode: "web",
			match_code: null,
			confirm_hash: null,
			code_enc: null,
			error: null,
		});
	});
});
