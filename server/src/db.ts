import { Database } from "bun:sqlite";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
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
	migrate(db);
	if (path !== ":memory:") chmodSync(path, 0o600);
	return db;
}

export function migrate(db: Database): number {
	const files = readdirSync(MIGRATIONS_DIR)
		.filter((f) => /^\d{3}_.+\.sql$/.test(f))
		.sort();
	const current = (
		db.query("PRAGMA user_version").get() as { user_version: number }
	).user_version;
	let version = current;
	for (const file of files) {
		const n = Number(file.slice(0, 3));
		if (n <= version) continue;
		const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
		db.transaction(() => {
			db.exec(sql);
			db.exec(`PRAGMA user_version = ${n}`);
		})();
		version = n;
	}
	return version;
}
