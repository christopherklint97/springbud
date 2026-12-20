// Lists or revokes paired devices.
//   docker compose exec app bun scripts/devices.ts list
//   docker compose exec app bun scripts/devices.ts revoke <id or id prefix>
//   docker compose exec app bun scripts/devices.ts admin|unadmin <id or id prefix>
import { listDevices, revokeDevice, setAdmin } from "../src/auth/tokens.ts";
import { loadEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";

const [cmd, arg] = process.argv.slice(2);
const db = openDb(loadEnv().dbPath);
const fmt = (ms: number | null) =>
	ms ? new Date(ms).toLocaleString("sv-SE") : "-";

if (cmd === "list" || !cmd) {
	const devices = listDevices(db);
	if (!devices.length) console.log("No paired devices.");
	for (const d of devices) {
		const state = d.revoked_at
			? `revoked ${fmt(d.revoked_at)}`
			: d.is_admin
				? "active, admin"
				: "active";
		console.log(
			`${d.id}  ${d.name.padEnd(20)}  paired ${fmt(d.created_at)}  seen ${fmt(d.last_seen_at)}  ${state}`,
		);
	}
} else if (cmd === "revoke" && arg) {
	const d = revokeDevice(db, arg);
	if (!d) {
		console.error(
			"No single active device matches (give the full id or at least 6 characters).",
		);
		process.exitCode = 1;
	} else console.log(`Revoked ${d.id} (${d.name}).`);
} else if ((cmd === "admin" || cmd === "unadmin") && arg) {
	const d = setAdmin(db, arg, cmd === "admin");
	if (!d) {
		console.error(
			"No single active device matches (give the full id or at least 6 characters).",
		);
		process.exitCode = 1;
	} else
		console.log(
			`${d.name} (${d.id}) is ${d.is_admin ? "now an admin" : "no longer an admin"}.`,
		);
} else {
	console.error(
		"usage: devices.ts list | revoke <id> | admin <id> | unadmin <id>",
	);
	process.exitCode = 2;
}
db.close();
