// Outgoing email: sign-in codes. Resend in production; in tests (NODE_ENV=test) and local
// development, an outbox file (JSON lines) that tests read the codes from. Never both: with
// NODE_ENV=test the server cannot reach Resend at all. Addresses and codes are never logged.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Env } from "../config.ts";
import { log } from "../log.ts";

export type Mail = {
	to: string;
	subject: string;
	text: string;
	html: string;
};

export interface Mailer {
	readonly name: string;
	send(mail: Mail): Promise<void>;
}

/** Keeps sent mail in memory (unit tests). */
export class MemoryMailer implements Mailer {
	readonly name = "memory";
	sent: Mail[] = [];
	async send(mail: Mail): Promise<void> {
		this.sent.push(mail);
	}
}

/** Appends each mail as a JSON line to a file (mode 600): end-to-end tests and development. */
export class FileMailer implements Mailer {
	readonly name = "file";
	constructor(readonly path: string) {}
	async send(mail: Mail): Promise<void> {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		appendFileSync(
			this.path,
			`${JSON.stringify({ ...mail, at: new Date().toISOString() })}\n`,
			{ mode: 0o600 },
		);
	}
}

export class ResendMailer implements Mailer {
	readonly name = "resend";
	constructor(
		private readonly apiKey: string,
		private readonly from: string,
		private readonly doFetch: typeof fetch = fetch,
	) {}

	async send(mail: Mail): Promise<void> {
		const res = await this.doFetch("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${this.apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				from: this.from,
				to: [mail.to],
				subject: mail.subject,
				text: mail.text,
				html: mail.html,
			}),
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) {
			// Resend's messages can quote the recipient: keep only its error name.
			const body = (await res.json().catch(() => ({}))) as { name?: unknown };
			const name =
				typeof body.name === "string" ? body.name.slice(0, 60) : "unknown";
			throw new Error(`Resend HTTP ${res.status} (${name})`);
		}
	}
}

/**
 * The mailer for this environment, or null (email sign-in off). NODE_ENV=test always writes to
 * the outbox file (EMAIL_OUTBOX, default <DATA_DIR>/outbox.jsonl) and never calls Resend.
 */
export function mailerFromEnv(
	env: Env,
	nodeEnv = process.env.NODE_ENV,
): Mailer | null {
	if (nodeEnv === "test")
		return new FileMailer(
			env.EMAIL_OUTBOX || join(env.DATA_DIR, "outbox.jsonl"),
		);
	if (env.RESEND_API_KEY && env.EMAIL_FROM)
		return new ResendMailer(env.RESEND_API_KEY, env.EMAIL_FROM);
	if (env.EMAIL_OUTBOX) return new FileMailer(env.EMAIL_OUTBOX);
	return null;
}

/** Sends without waiting (the answer to the person must not depend on it); failures are logged. */
export function sendInBackground(mailer: Mailer, mail: Mail): void {
	mailer.send(mail).catch((err) =>
		log.warn("email failed", {
			mailer: mailer.name,
			error: (err as Error).message,
		}),
	);
}

const escapeHtml = (s: string) =>
	s.replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			] as string,
	);

/** The sign-in code email, in Swedish or English. */
export function codeMail(
	to: string,
	code: string,
	lang: "sv" | "en",
	purpose: "signin" | "verify",
	publicUrl: string,
): Mail {
	const host = (() => {
		try {
			return new URL(publicUrl).host;
		} catch {
			return "Springbud";
		}
	})();
	const t =
		lang === "sv"
			? {
					subject: `${code} är din Springbud-kod`,
					intro:
						purpose === "signin"
							? "Din kod för att logga in i Springbud:"
							: "Din kod för att bekräfta e-postadressen i Springbud:",
					outro: `Koden gäller i 10 minuter och kan användas en gång. Bad du inte om den? Då kan du strunta i det här mejlet.`,
				}
			: {
					subject: `${code} is your Springbud code`,
					intro:
						purpose === "signin"
							? "Your code to sign in to Springbud:"
							: "Your code to confirm this email address in Springbud:",
					outro:
						"The code works once, for 10 minutes. Didn't ask for it? Then you can ignore this email.",
				};
	return {
		to,
		subject: t.subject,
		text: `${t.intro}\n\n${code}\n\n${t.outro}\n\n${host}\n`,
		html: `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;color:#1d2a1f">
<p>${escapeHtml(t.intro)}</p>
<p style="font-size:28px;font-weight:600;letter-spacing:4px;font-family:ui-monospace,Menlo,monospace">${code}</p>
<p style="color:#5b665c">${escapeHtml(t.outro)}</p>
<p style="color:#5b665c">${escapeHtml(host)}</p>
</body></html>`,
	};
}
