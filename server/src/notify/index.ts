import type { Env } from "../config.ts";
import { log } from "../log.ts";
import type { NoteView } from "../notes/store.ts";
import type { User } from "../users/store.ts";

/** A message for a user that is not about a note (e.g. an admin: someone asked for access). */
export type Alert = { title: string; message: string; path: string };

/** A push channel for finished notes. ntfy works today; APNs comes with the native apps. */
export interface PushProvider {
	readonly name: string;
	/** Pushes to the note owner's own channel; does nothing when they have none. */
	send(note: NoteView, user: User): Promise<void>;
	/** Pushes an alert to the user's own channel; does nothing when they have none. */
	alert?(alert: Alert, user: User): Promise<void>;
}

function title(note: NoteView): string {
	switch (note.status) {
		case "done":
			return note.target ? `Done · ${note.target}` : "Done";
		case "needs_approval":
			return "Approve?";
		case "failed":
			return "Failed";
		default:
			return "Springbud";
	}
}

function message(note: NoteView): string {
	if (note.status === "needs_approval") {
		return `${note.target ?? "?"}: ${note.instruction ?? ""}`.slice(0, 300);
	}
	if (note.status === "failed")
		return (note.error ?? "Something went wrong").slice(0, 300);
	return (note.summary ?? note.result ?? "").slice(0, 300) || "Done";
}

function sameOrigin(a: string, b: string): boolean {
	try {
		return new URL(a).origin === new URL(b).origin;
	} catch {
		return false;
	}
}

export class NtfyProvider implements PushProvider {
	readonly name = "ntfy";
	constructor(
		private readonly env: Env,
		private readonly doFetch: typeof fetch = fetch,
	) {}

	/** The user's own ntfy topic (NTFY_URL is copied to the first user at start). */
	urlFor(user: User): string {
		return user.ntfy_url ?? "";
	}

	async alert(alert: Alert, user: User): Promise<void> {
		const url = this.urlFor(user);
		if (!url) return;
		await this.post(url, alert.message, {
			Title: alert.title,
			Tags: "bell",
			Click: `${this.env.PUBLIC_URL}${alert.path}`,
		});
	}

	private async post(
		url: string,
		body: string,
		headers: Record<string, string>,
	): Promise<void> {
		// NTFY_TOKEN is for the NTFY_URL server: never sent anywhere else.
		if (this.env.NTFY_TOKEN && sameOrigin(url, this.env.NTFY_URL))
			headers.Authorization = `Bearer ${this.env.NTFY_TOKEN}`;
		const res = await this.doFetch(url, {
			method: "POST",
			headers,
			body,
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
	}

	async send(note: NoteView, user: User): Promise<void> {
		const url = this.urlFor(user);
		if (!url) return;
		const headers: Record<string, string> = {
			Title: title(note),
			Tags:
				note.status === "failed"
					? "warning"
					: note.status === "needs_approval"
						? "question"
						: "white_check_mark",
			Click: `${this.env.PUBLIC_URL}/#note=${note.id}`,
			Priority: note.status === "needs_approval" ? "high" : "default",
		};
		const body = this.env.NTFY_INCLUDE_RESULT
			? message(note)
			: "Open Springbud to see the result.";
		await this.post(url, body, headers);
	}
}

/**
 * Apple Push Notification service, for the native apps (needs an Apple Developer account and a
 * .p8 key). Not implemented in this phase: it only defines where it plugs in.
 */
export class ApnsProvider implements PushProvider {
	readonly name = "apns";
	async send(_note: NoteView, _user: User): Promise<void> {
		throw new Error("APNs is not implemented yet");
	}
}

export class Notifier {
	constructor(private readonly providers: PushProvider[]) {}

	static fromEnv(env: Env): Notifier {
		const providers: PushProvider[] = [];
		providers.push(new NtfyProvider(env));
		return new Notifier(providers);
	}

	/**
	 * Pushes an alert to each of these users' own channels. Failures are logged, never thrown;
	 * false when any failed.
	 */
	async alert(alert: Alert, users: User[]): Promise<boolean> {
		const results = await Promise.all(
			this.providers.flatMap((p) =>
				users.map((u) =>
					(p.alert?.(alert, u) ?? Promise.resolve()).then(
						() => true,
						(err) => {
							log.warn("push failed", {
								provider: p.name,
								user: u.id,
								error: (err as Error).message,
							});
							return false;
						},
					),
				),
			),
		);
		return results.every(Boolean);
	}

	/** Pushes final and approval states. Failures are logged, never thrown. */
	async notify(note: NoteView, user: User): Promise<void> {
		if (!["done", "needs_approval", "failed"].includes(note.status)) return;
		await Promise.all(
			this.providers.map((p) =>
				p.send(note, user).catch((err) =>
					log.warn("push failed", {
						provider: p.name,
						note: note.id,
						error: (err as Error).message,
					}),
				),
			),
		);
	}
}
