import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookTargetConfig } from "../config.ts";
import type { HandoffInput, HandoffOutput, TargetRunner } from "./runner.ts";

/** Hex HMAC-SHA256 of "<timestamp>.<body>". */
export function signWebhook(
	secret: string,
	timestamp: number,
	body: string,
): string {
	return createHmac("sha256", secret)
		.update(`${timestamp}.${body}`)
		.digest("hex");
}

/**
 * Receiver-side check, exported for tests and as a reference for webhook receivers: the
 * signature header is "v1=<hex>", and the timestamp must be within `toleranceSeconds`.
 */
export function verifyWebhook(
	secret: string,
	signatureHeader: string,
	timestampHeader: string,
	body: string,
	nowSeconds = Math.floor(Date.now() / 1000),
	toleranceSeconds = 300,
): boolean {
	const ts = Number(timestampHeader);
	if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds)
		return false;
	const given = signatureHeader.startsWith("v1=")
		? signatureHeader.slice(3)
		: "";
	const expected = signWebhook(secret, ts, body);
	if (given.length !== expected.length) return false;
	return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export function webhookBody(
	t: WebhookTargetConfig,
	input: HandoffInput,
): string {
	return JSON.stringify({
		type: "springbud.note",
		noteId: input.noteId,
		createdAt: input.createdAt,
		target: t.id,
		instruction: input.instruction,
		transcript: input.transcript,
		language: input.language,
		// Who sent it, so a shared webhook can tell household members apart.
		user: { id: input.user.id, name: input.user.name },
		conversation: { mode: input.mode, key: input.conversation.key },
	});
}

const MAX_RESPONSE = 64 * 1024;

/** POSTs the note as signed JSON. A JSON reply with `result`, `message` or `text` becomes the result. */
export class WebhookRunner implements TargetRunner {
	constructor(
		private readonly target: WebhookTargetConfig,
		private readonly opts: {
			secret: string | undefined;
			timeoutMs: number;
			fetch?: typeof fetch;
			now?: () => number;
		},
	) {}

	async run(input: HandoffInput): Promise<HandoffOutput> {
		if (!this.opts.secret) {
			throw new Error(`webhook secret ${this.target.secretEnv} is not set`);
		}
		const body = webhookBody(this.target, input);
		const ts = Math.floor((this.opts.now?.() ?? Date.now()) / 1000);
		const doFetch = this.opts.fetch ?? fetch;
		const res = await doFetch(this.target.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "Springbud-Webhook/1",
				"X-Springbud-Delivery": input.noteId,
				"X-Springbud-Timestamp": String(ts),
				"X-Springbud-Signature": `v1=${signWebhook(this.opts.secret, ts, body)}`,
			},
			body,
			redirect: "manual",
			signal: AbortSignal.timeout(
				(this.target.timeoutSeconds ?? 0) * 1000 ||
					Math.min(this.opts.timeoutMs, 30_000),
			),
		});
		const text = (await res.text()).slice(0, MAX_RESPONSE);
		if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
		let output = `Delivered (HTTP ${res.status}).`;
		try {
			const json = JSON.parse(text) as Record<string, unknown>;
			const msg = json.result ?? json.message ?? json.text;
			if (typeof msg === "string" && msg.trim()) output = msg.trim();
		} catch {
			if (
				text.trim() &&
				(res.headers.get("content-type") ?? "").startsWith("text/plain")
			)
				output = text.trim();
		}
		return { output, sessionRef: null };
	}
}
