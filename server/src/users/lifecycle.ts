// Adding and deleting a user, shared by the admin API and scripts/users.ts: the database rows and
// the user's agent account (Unix account, home, workspace) go together.
import type { Database } from "bun:sqlite";
import { log } from "../log.ts";
import { deleteAudio } from "../notes/audio.ts";
import type { UnixAccounts } from "./accounts.ts";
import { createUser, deleteUserRows, getUser, type User } from "./store.ts";

/** Creates the user and their agent account; without the account, the user is not kept. */
export async function addUser(
	db: Database,
	accounts: UnixAccounts,
	name: string,
	opts: { admin?: boolean; now?: number; email?: string } = {},
): Promise<User> {
	const user = createUser(db, name, opts);
	try {
		await accounts.ensure(user);
	} catch (err) {
		db.query("DELETE FROM users WHERE id = ?").run(user.id);
		throw err;
	}
	log.info("user created", { user: user.id, admin: user.is_admin === 1 });
	return user;
}

/**
 * Deletes a user with everything they own: devices, notes and their audio, conversations,
 * settings, usage, connected apps with their encrypted tokens, and the agent account with its
 * home (CLI sign-ins, sessions) and workspace.
 */
export async function removeUser(
	db: Database,
	accounts: UnixAccounts,
	id: number,
): Promise<User> {
	const target = getUser(db, id);
	// The rows go first: the user's devices stop working at once, even if the account removal fails.
	const { user, audio } = deleteUserRows(db, id);
	for (const path of audio) deleteAudio(path);
	await accounts.remove(target ?? user);
	log.info("user deleted", { user: user.id });
	return user;
}
