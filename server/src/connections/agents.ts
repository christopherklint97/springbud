// "Connect Claude" / "Connect ChatGPT": drives the official CLIs' own sign-in flows as the user's
// own agent account (sb-u<id>) and relays them to that user's browser. Each user signs in to
// their own accounts; nobody can see or drive another user's sign-in.
//
// What the server sees and keeps:
// - It reads the CLI's terminal output only to find the sign-in link (and, for Codex, the device
//   code that the user types on the provider's page). That output stays in memory, is never
//   logged, and is dropped when the login ends.
// - The one-time code the user pastes back is written straight to the CLI's stdin. It is not
//   logged, stored or kept in memory afterwards.
// - It never reads, copies or stores the CLIs' credential files or tokens: they are written by
//   the CLI, as the user's account, into a home the server's user cannot read. Status comes from
//   the CLIs' own status commands.
import { log } from "../log.ts";
import {
	type AgentAccount,
	commandFor,
	type Launch,
} from "../targets/runner.ts";

export const AGENT_PROVIDERS = ["claude", "codex"] as const;
export type AgentProvider = (typeof AGENT_PROVIDERS)[number];

export type LoginState =
	| "starting" // the CLI is starting
	| "open_link" // the user opens the link (and pastes a code back, for Claude)
	| "verifying" // the code went to the CLI; waiting for it to finish
	| "done"
	| "failed"
	| "cancelled";

export type LoginView = {
	provider: AgentProvider;
	state: LoginState;
	/** The provider's sign-in page, as printed by the CLI (allow-listed hosts only). */
	url: string | null;
	/** Codex device flow: the code the user enters on the provider's page. */
	userCode: string | null;
	/** Claude: the provider's page shows a code that the user pastes back here. */
	needsCode: boolean;
	method: "subscription" | "console" | "device";
	error: string | null;
	startedAt: string;
	expiresAt: string;
};

export type AgentStatus = {
	provider: AgentProvider;
	connected: boolean;
	/** e.g. "claude.ai", "console", "chatgpt", "api_key"; never an account secret. */
	method: string | null;
	plan: string | null;
	error: string | null;
};

export type Proc = {
	stdin: { write(data: string): unknown; end(): unknown };
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	exited: Promise<number>;
	kill(signal?: string): void;
};

export type AgentConnectionsOptions = {
	/** How the CLIs are started (the launcher, as each user's own account). */
	launch: Launch;
	/** How long a login may stay open. The Codex device code expires after 15 minutes. */
	loginTimeoutMs?: number;
	now?: () => number;
	/** Starts a process (tests record the command lines). */
	spawn?: (argv: string[], env: Record<string, string>, stdin: string) => Proc;
};

const LOGIN_TIMEOUT_MS = 15 * 60_000;
const STATUS_TIMEOUT_MS = 20_000;
const MAX_BUFFER = 16 * 1024;

// Where the CLIs send the user. A link to anywhere else is not shown.
const URL_HOSTS: Record<AgentProvider, RegExp> = {
	claude:
		/^(claude\.ai|claude\.com|[a-z0-9-]+\.claude\.com|[a-z0-9-]+\.claude\.ai|console\.anthropic\.com|[a-z0-9-]+\.anthropic\.com)$/,
	codex: /^(auth\.openai\.com|chatgpt\.com|[a-z0-9-]+\.chatgpt\.com)$/,
};

// Terminal escape sequences, built from strings so the source has no control characters.
const ESC = "\u001b";
const BEL = "\u0007";
const OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const CSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const ESC_OTHER = new RegExp(`${ESC}[@-_]`, "g");

/** Terminal output as plain text: ANSI colours, OSC hyperlinks and carriage returns removed. */
export function plainText(raw: string): string {
	// OSC first (e.g. hyperlinks: ESC ] 8 ; ; url ESC \ text ESC ] 8 ; ; ESC \), then CSI
	// (colours, cursor movement).
	return raw
		.replace(OSC, "")
		.replace(CSI, "")
		.replace(ESC_OTHER, "")
		.replace(/\r/g, "");
}

/** The first sign-in link on an allow-listed host, or null. */
export function findLoginUrl(
	provider: AgentProvider,
	text: string,
): string | null {
	for (const m of text.matchAll(/https:\/\/[^\s"'<>`]+/g)) {
		const raw = m[0].replace(/[).,;]+$/, "");
		try {
			const url = new URL(raw);
			if (url.protocol === "https:" && URL_HOSTS[provider].test(url.hostname))
				return url.toString();
		} catch {
			// not a URL
		}
	}
	return null;
}

/** The Codex device code (e.g. "ABCD-EFGHI"), printed after the link. */
export function findDeviceCode(text: string): string | null {
	const m = text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/);
	return m?.[1] ?? null;
}

/** A pasted sign-in code: printable ASCII, no spaces, bounded. */
export function validLoginCode(code: unknown): code is string {
	return (
		typeof code === "string" &&
		code.length >= 4 &&
		code.length <= 2048 &&
		/^[\x21-\x7e]+$/.test(code)
	);
}

type Login = {
	userId: number;
	view: LoginView;
	proc: Proc;
	buffer: string;
	timer: ReturnType<typeof setTimeout>;
	finished: Promise<void>;
};

export function spawnProc(
	argv: string[],
	env: Record<string, string>,
	stdin: string,
): Proc {
	const p = Bun.spawn(argv, {
		cwd: "/",
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	// The launcher's first line (no apps token for these commands).
	p.stdin.write(stdin);
	return {
		stdin: {
			write: (d: string) => p.stdin.write(d),
			end: () => p.stdin.end(),
		},
		stdout: p.stdout as ReadableStream<Uint8Array>,
		stderr: p.stderr as ReadableStream<Uint8Array>,
		exited: p.exited,
		kill: (s?: string) => p.kill((s ?? "SIGTERM") as NodeJS.Signals),
	};
}

async function readAll(
	stream: ReadableStream<Uint8Array>,
	max = MAX_BUFFER,
): Promise<string> {
	const reader = stream.getReader();
	const dec = new TextDecoder();
	let out = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (out.length < max) out += dec.decode(value, { stream: true });
	}
	return out.slice(0, max);
}

/** Logins are per user and provider. */
function key(userId: number, provider: AgentProvider): string {
	return `${userId}:${provider}`;
}

export class AgentConnections {
	private readonly logins = new Map<string, Login>();
	private readonly now: () => number;
	private readonly spawn: NonNullable<AgentConnectionsOptions["spawn"]>;

	constructor(private readonly o: AgentConnectionsOptions) {
		this.now = o.now ?? Date.now;
		this.spawn = o.spawn ?? spawnProc;
	}

	private command(
		account: AgentAccount,
		provider: AgentProvider,
		args: string[],
		timeoutMs: number,
	) {
		return commandFor({
			cli: provider,
			args,
			workdir: null,
			stdin: "",
			timeoutMs,
			account,
			launch: this.o.launch,
		});
	}

	/** Runs a short CLI command (status, logout) and returns its output, never logged. */
	private async run(
		account: AgentAccount,
		provider: AgentProvider,
		args: string[],
	): Promise<{ code: number; out: string }> {
		const { argv, env, stdin } = this.command(
			account,
			provider,
			args,
			STATUS_TIMEOUT_MS,
		);
		const proc = this.spawn(argv, env, stdin);
		proc.stdin.end();
		const timer = setTimeout(() => proc.kill("SIGKILL"), STATUS_TIMEOUT_MS);
		const [stdout, stderr] = await Promise.all([
			readAll(proc.stdout),
			readAll(proc.stderr),
		]);
		const code = await proc.exited;
		clearTimeout(timer);
		return { code, out: `${stdout}\n${stderr}` };
	}

	/** The user's own sign-in status, from the CLI's own status command. */
	async status(
		account: AgentAccount,
		provider: AgentProvider,
	): Promise<AgentStatus> {
		const base = { provider, method: null, plan: null, error: null };
		try {
			if (provider === "claude") {
				const { out } = await this.run(account, "claude", [
					"auth",
					"status",
					"--json",
				]);
				const json = out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1);
				const s = JSON.parse(json) as {
					loggedIn?: unknown;
					authMethod?: unknown;
					subscriptionType?: unknown;
				};
				const connected = s.loggedIn === true;
				return {
					...base,
					connected,
					method:
						connected && typeof s.authMethod === "string"
							? s.authMethod.slice(0, 40)
							: null,
					plan:
						connected && typeof s.subscriptionType === "string"
							? s.subscriptionType.slice(0, 40)
							: null,
				};
			}
			const { code, out } = await this.run(account, "codex", [
				"login",
				"status",
			]);
			const text = plainText(out);
			const connected =
				code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text);
			return {
				...base,
				connected,
				// Codex prints a masked API key after "API key"; only the method is kept.
				method: connected
					? /chatgpt/i.test(text)
						? "chatgpt"
						: /api key/i.test(text)
							? "api_key"
							: "other"
					: null,
			};
		} catch {
			return {
				...base,
				connected: false,
				error: "Could not read the sign-in status.",
			};
		}
	}

	current(userId: number, provider: AgentProvider): LoginView | null {
		return this.logins.get(key(userId, provider))?.view ?? null;
	}

	/**
	 * Starts the CLI's own sign-in as the user's account. A login of the same user already running
	 * for the provider is cancelled.
	 */
	start(
		account: AgentAccount,
		provider: AgentProvider,
		method: "subscription" | "console" = "subscription",
	): LoginView {
		const userId = account.userId;
		this.cancel(userId, provider);
		const timeoutMs = this.o.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
		const args =
			provider === "claude"
				? ["auth", "login", method === "console" ? "--console" : "--claudeai"]
				: ["login", "--device-auth"];
		const { argv, env, stdin } = this.command(
			account,
			provider,
			args,
			timeoutMs,
		);
		let proc: Proc;
		try {
			proc = this.spawn(argv, env, stdin);
		} catch {
			throw new Error("Could not start the CLI on the server.");
		}
		const started = this.now();
		const view: LoginView = {
			provider,
			state: "starting",
			url: null,
			userCode: null,
			needsCode: false,
			method: provider === "codex" ? "device" : method,
			error: null,
			startedAt: new Date(started).toISOString(),
			expiresAt: new Date(started + timeoutMs).toISOString(),
		};
		const login: Login = {
			userId,
			view,
			proc,
			buffer: "",
			timer: setTimeout(() => {
				if (!isOver(view.state)) {
					view.state = "failed";
					view.error = "The sign-in timed out. Start again.";
					proc.kill("SIGTERM");
				}
			}, timeoutMs),
			finished: Promise.resolve(),
		};
		login.timer.unref?.();
		this.logins.set(key(userId, provider), login);
		log.info("agent sign-in started", {
			provider,
			method: view.method,
			user: userId,
		});

		const watch = async (stream: ReadableStream<Uint8Array>) => {
			const reader = stream.getReader();
			const dec = new TextDecoder();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (login.buffer.length >= MAX_BUFFER) continue;
				login.buffer += dec.decode(value, { stream: true });
				this.scan(login);
			}
		};
		login.finished = (async () => {
			await Promise.all([
				watch(proc.stdout).catch(() => {}),
				watch(proc.stderr).catch(() => {}),
			]);
			const code = await proc.exited;
			clearTimeout(login.timer);
			login.buffer = "";
			view.url = null;
			view.userCode = null;
			view.needsCode = false;
			if (isOver(view.state)) return;
			if (code === 0) {
				const st = await this.status(account, provider);
				if (st.connected) view.state = "done";
				else {
					view.state = "failed";
					view.error = "The sign-in did not complete.";
				}
			} else {
				view.error = `The sign-in did not complete (exit ${code}). Start again.`;
				view.state = "failed";
			}
			log.info("agent sign-in ended", {
				provider,
				state: view.state,
				user: userId,
			});
		})();
		return view;
	}

	/** Reads the CLI output so far for the link, the device code and the paste prompt. */
	private scan(login: Login): void {
		const { view } = login;
		if (view.state !== "starting") return;
		const text = plainText(login.buffer);
		const url = findLoginUrl(view.provider, text);
		if (!url) return;
		if (view.provider === "codex") {
			const code = findDeviceCode(text.slice(text.indexOf(url) + url.length));
			if (!code) return;
			view.userCode = code;
		} else {
			view.needsCode = true;
		}
		view.url = url;
		view.state = "open_link";
	}

	/**
	 * Writes the code the user pasted to the CLI's stdin. The code is not logged or kept: once
	 * written, this function's reference is the last one.
	 */
	submitCode(
		userId: number,
		provider: AgentProvider,
		code: unknown,
	): LoginView {
		const login = this.logins.get(key(userId, provider));
		if (login?.view.state !== "open_link" || !login.view.needsCode) {
			throw new Error("No sign-in is waiting for a code.");
		}
		if (!validLoginCode(code))
			throw new Error("That does not look like a code.");
		login.proc.stdin.write(`${code}\n`);
		login.proc.stdin.end();
		login.view.state = "verifying";
		login.view.needsCode = false;
		return login.view;
	}

	cancel(userId: number, provider: AgentProvider): LoginView | null {
		const login = this.logins.get(key(userId, provider));
		if (!login) return null;
		if (!isOver(login.view.state)) {
			login.view.state = "cancelled";
			login.view.url = null;
			login.view.userCode = null;
			login.view.needsCode = false;
			login.proc.kill("SIGTERM");
		}
		clearTimeout(login.timer);
		return login.view;
	}

	/** Signs the CLI out with its own logout command. */
	async logout(
		account: AgentAccount,
		provider: AgentProvider,
	): Promise<AgentStatus> {
		this.cancel(account.userId, provider);
		await this.run(
			account,
			provider,
			provider === "claude" ? ["auth", "logout"] : ["logout"],
		);
		log.info("agent signed out", { provider, user: account.userId });
		return this.status(account, provider);
	}

	/** Resolves when the user's current login for the provider has ended (tests). */
	async settled(userId: number, provider: AgentProvider): Promise<void> {
		await this.logins.get(key(userId, provider))?.finished;
	}

	/** Cancels a user's sign-ins and forgets them (the user is disabled or deleted). */
	stopUser(userId: number): void {
		for (const p of AGENT_PROVIDERS) {
			this.cancel(userId, p);
			this.logins.delete(key(userId, p));
		}
	}

	stopAll(): void {
		for (const login of this.logins.values())
			this.cancel(login.userId, login.view.provider);
	}
}

function isOver(state: LoginState): boolean {
	return state === "done" || state === "failed" || state === "cancelled";
}
