// Each user's agent CLIs run as that user's own Unix account (sb-u<id>, uid from the database),
// with a home and a workspace only that account can open. The accounts live in the container's
// /etc/passwd, which the image starts without, so they are created again on every start (sync)
// and when a user is added (ensure). Creating and removing them needs root: the server may run
// only the springbud-account helper as root (see the Dockerfile's sudoers rule).
import { mkdirSync, rmSync } from "node:fs";
import { log } from "../log.ts";
import {
	type AgentAccount,
	agentAccount,
	type Launch,
} from "../targets/runner.ts";
import type { User } from "./store.ts";

export type Exec = (argv: string[]) => Promise<{ code: number; out: string }>;

export async function spawnExec(
	argv: string[],
): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(argv, {
		cwd: "/",
		env: { PATH: "/usr/bin:/bin" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const timer = setTimeout(() => proc.kill("SIGKILL"), 60_000);
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	const code = await proc.exited;
	clearTimeout(timer);
	return { code, out: `${stdout}${stderr}`.slice(0, 2000) };
}

export class UnixAccounts {
	private readonly exec: Exec;

	constructor(
		private readonly o: {
			launch: Launch;
			/** The root helper (docker/springbud-account), run through `sudo -n`. */
			helper: string;
			exec?: Exec;
		},
	) {
		this.exec = o.exec ?? spawnExec;
	}

	get isolated(): boolean {
		return this.o.launch.isolation === "accounts";
	}

	account(userId: number): AgentAccount {
		return agentAccount(userId, this.o.launch);
	}

	private async helper(args: string[]): Promise<void> {
		const res = await this.exec(["sudo", "-n", this.o.helper, ...args]);
		if (res.code !== 0)
			throw new Error(
				`springbud-account ${args[0]} failed (exit ${res.code}): ${res.out.replace(/\s+/g, " ").trim().slice(0, 300)}`,
			);
	}

	/** Without isolation: plain per-user directories, owned by the server's user. */
	private localDirs(userId: number): void {
		const a = this.account(userId);
		mkdirSync(a.home, { recursive: true, mode: 0o700 });
		mkdirSync(a.workspace, { recursive: true, mode: 0o700 });
	}

	/**
	 * On start: every user's account, home and workspace, with the uids stored in the database.
	 * User 1 adopts the old single-user agent home (once), so existing CLI sign-ins survive.
	 */
	async sync(users: User[]): Promise<void> {
		if (!this.isolated) {
			for (const u of users) this.localDirs(u.id);
			return;
		}
		const adopt = users.some((u) => u.id === 1) ? ["--adopt", "1"] : [];
		await this.helper([
			"sync",
			...adopt,
			...users.map((u) => `${u.id}:${u.unix_uid}`),
		]);
		log.info("agent accounts ready", { users: users.length });
	}

	async ensure(user: User): Promise<void> {
		if (!this.isolated) return this.localDirs(user.id);
		await this.helper(["ensure", String(user.id), String(user.unix_uid)]);
		log.info("agent account created", { user: user.id });
	}

	/** Stops the account's processes and deletes the account, its home and its workspace. */
	async remove(user: User): Promise<void> {
		if (!this.isolated) {
			const a = this.account(user.id);
			rmSync(a.home, { recursive: true, force: true });
			rmSync(a.workspace, { recursive: true, force: true });
			return;
		}
		await this.helper(["remove", String(user.id), String(user.unix_uid)]);
		log.info("agent account removed", { user: user.id });
	}
}
