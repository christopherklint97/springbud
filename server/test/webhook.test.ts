import { describe, expect, test } from "bun:test";
import {
	signWebhook,
	verifyWebhook,
	WebhookRunner,
} from "../src/targets/webhook.ts";
import { WEBHOOK } from "./helpers.ts";

const SECRET = "test-secret-123";
const NOW = 1_766_232_000;

const USER = {
	id: 1,
	name: "owner",
	account: {
		userId: 1,
		name: "sb-u1",
		home: "/agent-home/u1",
		workspace: "/workspace/u1",
	},
};

describe("webhook HMAC", () => {
	test("sign and verify", () => {
		const body = '{"a":1}';
		const sig = `v1=${signWebhook(SECRET, NOW, body)}`;
		expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);
		expect(verifyWebhook(SECRET, sig, String(NOW), body, NOW)).toBe(true);
		expect(verifyWebhook(SECRET, sig, String(NOW), '{"a":2}', NOW)).toBe(false);
		expect(verifyWebhook("other", sig, String(NOW), body, NOW)).toBe(false);
		expect(verifyWebhook(SECRET, sig, String(NOW), body, NOW + 301)).toBe(
			false,
		);
		expect(verifyWebhook(SECRET, sig.slice(3), String(NOW), body, NOW)).toBe(
			false,
		);
	});

	test("known vector (HMAC-SHA256 of '<ts>.<body>')", () => {
		const expected = new Bun.CryptoHasher("sha256", SECRET)
			.update(`${NOW}.hello`)
			.digest("hex");
		expect(signWebhook(SECRET, NOW, "hello")).toBe(expected);
	});

	test("the runner posts signed JSON and uses the reply as the result", async () => {
		let seen: Request | null = null;
		const fakeFetch = (async (url: string, init: RequestInit) => {
			seen = new Request(url, init);
			return Response.json({ result: "Lights on." });
		}) as unknown as typeof fetch;
		const runner = new WebhookRunner(WEBHOOK as never, {
			secret: SECRET,
			timeoutMs: 5000,
			fetch: fakeFetch,
			now: () => NOW * 1000,
		});
		const out = await runner.run({
			noteId: "n1",
			createdAt: "2026-12-20T12:00:00Z",
			transcript: "Tänd lampan",
			instruction: "Turn on the kitchen light",
			language: "sv",
			mode: "new",
			conversation: { key: "new:n1", sessionRef: null },
			user: USER,
		});
		expect(out).toEqual({ output: "Lights on.", sessionRef: null });
		const r = seen as unknown as Request;
		const body = await r.text();
		expect(JSON.parse(body)).toMatchObject({
			type: "springbud.note",
			noteId: "n1",
			target: "home",
			user: { id: 1, name: "owner" },
		});
		// Nothing about the agent account goes to a webhook.
		expect(body).not.toContain("sb-u1");
		expect(r.headers.get("x-springbud-timestamp")).toBe(String(NOW));
		expect(
			verifyWebhook(
				SECRET,
				r.headers.get("x-springbud-signature") ?? "",
				String(NOW),
				body,
				NOW,
			),
		).toBe(true);
		// The secret itself is never sent.
		expect(JSON.stringify([...r.headers])).not.toContain(SECRET);
		expect(body).not.toContain(SECRET);
	});

	test("fails without a secret and on non-2xx", async () => {
		const input = {
			noteId: "n",
			createdAt: "",
			transcript: "",
			instruction: "",
			language: null,
			mode: "new" as const,
			conversation: { key: "k", sessionRef: null },
			user: USER,
		};
		await expect(
			new WebhookRunner(WEBHOOK as never, {
				secret: undefined,
				timeoutMs: 1000,
			}).run(input),
		).rejects.toThrow("WEBHOOK_SECRET_HOME is not set");
		const failing = (async () =>
			new Response("no", { status: 500 })) as unknown as typeof fetch;
		await expect(
			new WebhookRunner(WEBHOOK as never, {
				secret: SECRET,
				timeoutMs: 1000,
				fetch: failing,
			}).run(input),
		).rejects.toThrow("HTTP 500");
	});
});
