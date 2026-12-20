// The invite list for email sign-in, and access requests.
//   docker compose exec app bun scripts/invites.ts list
//   docker compose exec app bun scripts/invites.ts add <email>
//   docker compose exec app bun scripts/invites.ts remove <email>
//   docker compose exec app bun scripts/invites.ts approve <email>
//   docker compose exec app bun scripts/invites.ts deny <email>
// An invited address signs in with a code sent to it; its first sign-in creates the user (with
// their own agent account). Removing an invite does not delete a user who already joined
// (bun scripts/users.ts delete <user> does). The same list is in Settings → Household.

import {
	addInvite,
	approveAccessRequest,
	denyAccessRequest,
	EmailError,
	listAccessRequests,
	listInvites,
	removeInvite,
} from "../src/auth/email.ts";
import { loadEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";

const [cmd, email] = process.argv.slice(2);
const env = loadEnv();
const db = openDb(env.dbPath);

function usage(): never {
	console.error("usage: invites.ts list | add|remove|approve|deny <email>");
	db.close();
	process.exit(2);
}

try {
	switch (cmd) {
		case undefined:
		case "list": {
			const invites = listInvites(db);
			const requests = listAccessRequests(db);
			console.log(`Invited (${invites.length}):`);
			for (const i of invites)
				console.log(
					`  ${i.email}  ${i.joined ? "joined" : "not signed in yet"}  since ${i.createdAt.slice(0, 10)}`,
				);
			console.log(`Waiting requests (${requests.length}):`);
			for (const r of requests)
				console.log(
					`  ${r.email}  asked ${r.count}× since ${r.firstAt.slice(0, 16).replace("T", " ")}`,
				);
			break;
		}
		case "add": {
			if (!email) usage();
			const r = addInvite(db, email, null);
			console.log(
				r.added ? `Invited ${r.email}.` : `${r.email} was already invited.`,
			);
			break;
		}
		case "remove":
			if (!email) usage();
			if (!removeInvite(db, email)) {
				console.error("Not on the invite list.");
				process.exitCode = 1;
			} else console.log("Removed from the invite list.");
			break;
		case "approve":
			if (!email) usage();
			if (!approveAccessRequest(db, email, null)) {
				console.error("No waiting request from that address.");
				process.exitCode = 1;
			} else console.log("Approved: the address is on the invite list.");
			break;
		case "deny":
			if (!email) usage();
			if (!denyAccessRequest(db, email)) {
				console.error("No waiting request from that address.");
				process.exitCode = 1;
			} else console.log("Denied.");
			break;
		default:
			usage();
	}
} catch (err) {
	console.error(err instanceof EmailError ? err.message : String(err));
	process.exitCode = 1;
} finally {
	db.close();
}
