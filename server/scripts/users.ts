// Household members.
//   docker compose exec app bun scripts/users.ts list
//   docker compose exec app bun scripts/users.ts create <name> [--admin]
//   docker compose exec app bun scripts/users.ts rename <user> <new name>
//   docker compose exec app bun scripts/users.ts disable|enable <user>
//   docker compose exec app bun scripts/users.ts admin|unadmin <user>
//   docker compose exec app bun scripts/users.ts limits <user> [--notes N|default] [--spend USD|default]
//   docker compose exec -it app bun scripts/users.ts delete <user> [--yes]
// <user> is a name or an id. Each user gets their own agent account (sb-u<id>) with a private
// home and workspace; delete removes the user's devices, notes, connections and that account.
// After create, pair the person's device: bun scripts/pair.ts --user <name>.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { loadEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { launchFromEnv } from "../src/targets/runner.ts";
import { UnixAccounts } from "../src/users/accounts.ts";
import { limitsFor, today, usageOn } from "../src/users/data.ts";
import { addUser, removeUser } from "../src/users/lifecycle.ts";
import {
	accountName,
	findUser,
	listUsers,
	renameUser,
	setUserAdmin,
	setUserDisabled,
	setUserLimits,
	type User,
	UserError,
} from "../src/users/store.ts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		admin: { type: "boolean", default: false },
		yes: { type: "boolean", default: false },
		notes: { type: "string" },
		spend: { type: "string" },
	},
});
const [cmd, ref, ...rest] = positionals;
const env = loadEnv();
const db = openDb(env.dbPath);
const accounts = new UnixAccounts({
	launch: launchFromEnv(env),
	helper: env.AGENT_ACCOUNT_HELPER,
});

function usage(): never {
	console.error(
		"usage: users.ts list | create <name> [--admin] | rename <user> <name> | disable|enable <user> | admin|unadmin <user> | limits <user> [--notes N|default] [--spend USD|default] | delete <user> [--yes]",
	);
	db.close();
	process.exit(2);
}

function need(r: string | undefined): User {
	if (!r) usage();
	const u = findUser(db, r);
	if (!u) {
		console.error(`No user "${r}".`);
		db.close();
		process.exit(1);
	}
	return u;
}

function show(u: User): string {
	const flags = [
		u.is_admin ? "admin" : null,
		u.disabled_at ? "disabled" : null,
	].filter(Boolean);
	const lim = limitsFor(u, env);
	const used = usageOn(db, u.id, today(env));
	const devices = (
		db
			.query(
				"SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND revoked_at IS NULL",
			)
			.get(u.id) as { n: number }
	).n;
	return `${String(u.id).padStart(3)}  ${u.name.padEnd(20)}  ${accountName(u.id).padEnd(8)} uid ${u.unix_uid}  devices ${devices}  today ${used.notes}/${lim.notes || "∞"} notes, $${used.costUsd.toFixed(3)}/${lim.spendUsd ? `$${lim.spendUsd}` : "∞"}${flags.length ? `  (${flags.join(", ")})` : ""}`;
}

function limit(v: string | undefined, kind: "notes" | "spend") {
	if (v === undefined) return undefined;
	if (v === "default") return null;
	const n = Number(v);
	if (
		!Number.isFinite(n) ||
		n < 0 ||
		(kind === "notes" && !Number.isInteger(n))
	)
		throw new UserError(`--${kind}: a number ≥ 0 or "default"`);
	return n;
}

async function confirm(u: User): Promise<boolean> {
	if (values.yes) return true;
	if (!process.stdin.isTTY) {
		console.error("Not a terminal: add --yes to delete without asking.");
		return false;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await rl.question(
		`Delete ${u.name} with all their devices, notes, connections and agent home? Type the name to confirm: `,
	);
	rl.close();
	return answer.trim().toLocaleLowerCase() === u.name.toLocaleLowerCase();
}

try {
	switch (cmd) {
		case undefined:
		case "list":
			for (const u of listUsers(db)) console.log(show(u));
			break;
		case "create": {
			if (!ref) usage();
			const u = await addUser(db, accounts, ref, { admin: values.admin });
			console.log(`Created ${show(u)}`);
			console.log(
				`Pair their device: bun scripts/pair.ts --user ${JSON.stringify(u.name)}`,
			);
			break;
		}
		case "rename": {
			const u = need(ref);
			const name = rest.join(" ").trim();
			if (!name) usage();
			console.log(show(renameUser(db, u.id, name)));
			break;
		}
		case "disable":
		case "enable":
			console.log(show(setUserDisabled(db, need(ref).id, cmd === "disable")));
			break;
		case "admin":
		case "unadmin":
			console.log(show(setUserAdmin(db, need(ref).id, cmd === "admin")));
			break;
		case "limits": {
			const u = need(ref);
			console.log(
				show(
					setUserLimits(db, u.id, {
						dailyNotes: limit(values.notes, "notes"),
						dailySpendUsd: limit(values.spend, "spend"),
					}),
				),
			);
			break;
		}
		case "delete": {
			const u = need(ref);
			if (!(await confirm(u))) {
				console.log("Not deleted.");
				process.exitCode = 1;
				break;
			}
			await removeUser(db, accounts, u.id);
			console.log(
				`Deleted ${u.name} and the agent account ${accountName(u.id)}.`,
			);
			break;
		}
		default:
			usage();
	}
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err));
	process.exitCode = 1;
} finally {
	db.close();
}
