// Creates a one-time pairing code and prints it with a QR code.
//   docker compose exec app bun scripts/pair.ts [--name "iPhone"] [--ttl 10] [--admin]
// The first device paired on a server becomes its admin (it may connect accounts and apps);
// --admin makes the device that uses this code an admin too.
// The QR code opens the web recorder with the code filled in; the native apps read the same link.
import { parseArgs } from "node:util";
import { renderUnicodeCompact } from "uqr";
import { createPairingCode } from "../src/auth/tokens.ts";
import { loadEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";

const { values } = parseArgs({
	options: {
		name: { type: "string", default: "Device" },
		ttl: { type: "string" },
		admin: { type: "boolean", default: false },
	},
});
const env = loadEnv();
const ttl = Math.min(
	Math.max(Number(values.ttl ?? env.PAIRING_CODE_TTL_MINUTES) || 10, 1),
	60,
);
const db = openDb(env.dbPath);
const { code, expiresAt } = createPairingCode(
	db,
	values.name ?? "Device",
	ttl,
	Date.now(),
	values.admin,
);
db.close();

const link = `${env.PUBLIC_URL}/pair#code=${code}`;
console.log(renderUnicodeCompact(link, { border: 2 }));
console.log(`\n  Pairing code: ${code}`);
console.log(`  Link:         ${link}`);
console.log(
	`  Valid until:  ${new Date(expiresAt).toLocaleString("sv-SE")} (single use)${values.admin ? "\n  Admin:        yes" : ""}\n`,
);
