// Creates a one-time pairing code for a user and prints it with a QR code.
//   docker compose exec app bun scripts/pair.ts [--user <name or id>] [--name "iPhone"] [--ttl 10]
// The device that uses the code belongs to that user (default: the only user, when there is just
// one). Admin rights belong to users, not devices: see scripts/users.ts.
// The QR code opens the web recorder with the code filled in; the native apps read the same link.
import { parseArgs } from "node:util";
import { renderUnicodeCompact } from "uqr";
import { createPairingCode } from "../src/auth/tokens.ts";
import { loadEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { findUser, listUsers } from "../src/users/store.ts";

const { values } = parseArgs({
	options: {
		user: { type: "string" },
		name: { type: "string", default: "Device" },
		ttl: { type: "string" },
	},
});
const env = loadEnv();
const ttl = Math.min(
	Math.max(Number(values.ttl ?? env.PAIRING_CODE_TTL_MINUTES) || 10, 1),
	60,
);
const db = openDb(env.dbPath);
const users = listUsers(db);
const user = values.user
	? findUser(db, values.user)
	: users.length === 1
		? users[0]
		: null;
if (!user) {
	console.error(
		values.user
			? `No user "${values.user}". See: bun scripts/users.ts list`
			: "Say whose device this is: --user <name or id> (bun scripts/users.ts list).",
	);
	db.close();
	process.exit(2);
}
if (user.disabled_at !== null) {
	console.error(`${user.name} is disabled.`);
	db.close();
	process.exit(1);
}
const { code, expiresAt } = createPairingCode(
	db,
	user.id,
	values.name ?? "Device",
	ttl,
	Date.now(),
);
db.close();

const link = `${env.PUBLIC_URL}/pair#code=${code}`;
console.log(renderUnicodeCompact(link, { border: 2 }));
console.log(`\n  Pairing code: ${code}`);
console.log(`  Link:         ${link}`);
console.log(`  User:         ${user.name}`);
console.log(
	`  Valid until:  ${new Date(expiresAt).toLocaleString("sv-SE")} (single use)\n`,
);
