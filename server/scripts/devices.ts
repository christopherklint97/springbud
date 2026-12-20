// Lists or revokes paired devices.
//   docker compose exec app bun scripts/devices.ts list [--user <name or id>]
//   docker compose exec app bun scripts/devices.ts revoke <id or id prefix>
// Admin rights belong to users: see scripts/users.ts.
import { parseArgs } from "node:util";
import { listDevices, revokeDevice } from "../src/auth/tokens.ts";
import { loadEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { findUser, listUsers } from "../src/users/store.ts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { user: { type: "string" } },
});
const [cmd, arg] = positionals;
const db = openDb(loadEnv().dbPath);
const fmt = (ms: number | null) =>
	ms ? new Date(ms).toLocaleString("sv-SE") : "-";

if (cmd === "list" || !cmd) {
	const only = values.user ? findUser(db, values.user) : null;
	if (values.user && !only) {
		console.error(`No user "${values.user}".`);
		process.exitCode = 1;
	} else {
		const names = new Map(listUsers(db).map((u) => [u.id, u.name]));
		const devices = listDevices(db, only?.id ?? null);
		if (!devices.length) console.log("No paired devices.");
		for (const d of devices) {
			const state = d.revoked_at ? `revoked ${fmt(d.revoked_at)}` : "active";
			console.log(
				`${d.id}  ${d.name.padEnd(20)}  ${(names.get(d.user_id) ?? "?").padEnd(16)}  paired ${fmt(d.created_at)}  seen ${fmt(d.last_seen_at)}  ${state}`,
			);
		}
	}
} else if (cmd === "revoke" && arg) {
	const d = revokeDevice(db, arg, null);
	if (!d) {
		console.error(
			"No single active device matches (give the full id or at least 6 characters).",
		);
		process.exitCode = 1;
	} else console.log(`Revoked ${d.id} (${d.name}).`);
} else {
	console.error("usage: devices.ts list [--user <name>] | revoke <id>");
	process.exitCode = 2;
}
db.close();
