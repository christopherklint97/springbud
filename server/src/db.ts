import { Database } from "bun:sqlite";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATIONS_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"migrations",
);

/** Opens (and migrates) the database. Use ":memory:" in tests. */
export function openDb(path: string): Database {
	if (path !== ":memory:") {
		const dir = dirname(path);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	const db = new Database(path, { create: true, strict: true });
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec("PRAGMA foreign_keys = ON");
	if (path !== ":memory:")
		backupBeforeMigrating(db, join(dirname(path), "backups"));
	migrate(db);
	if (path !== ":memory:") chmodSync(path, 0o600);
	return db;
}

function migrationFiles(): string[] {
	return readdirSync(MIGRATIONS_DIR)
		.filter((f) => /^\d{3}_.+\.sql$/.test(f))
		.sort();
}

function schemaVersion(db: Database): number {
	return (db.query("PRAGMA user_version").get() as { user_version: number })
		.user_version;
}

/**
 * Copies an existing database (mode 600) to `dir` before new migrations run on it, keeping the
 * newest five copies. Returns the copy's path, or null when nothing is pending.
 */
export function backupBeforeMigrating(
	db: Database,
	dir: string,
	now = new Date(),
): string | null {
	const current = schemaVersion(db);
	if (current === 0) return null; // a new database: nothing to keep
	const latest = Number(migrationFiles().at(-1)?.slice(0, 3) ?? 0);
	if (latest <= current) return null;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
	const file = join(dir, `pre-migrate-v${current}-${stamp}.db`);
	if (existsSync(file)) return file;
	db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
	chmodSync(file, 0o600);
	const old = readdirSync(dir)
		.filter((f) => f.startsWith("pre-migrate-"))
		.sort()
		.slice(0, -5);
	for (const f of old) rmSync(join(dir, f), { force: true });
	return file;
}

/** Applies the pending migrations (up to `upTo`: tests build older schemas). */
export function migrate(db: Database, upTo = Number.POSITIVE_INFINITY): number {
	const files = migrationFiles();
	const current = schemaVersion(db);
	let version = current;
	for (const file of files) {
		const n = Number(file.slice(0, 3));
		if (n <= version || n > upTo) continue;
		const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
		db.transaction(() => {
			db.exec(sql);
			db.exec(`PRAGMA user_version = ${n}`);
		})();
		version = n;
	}
	return version;
}
