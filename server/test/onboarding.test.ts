import { describe, expect, test } from "bun:test";
import { addInvite } from "../src/auth/email.ts";
import {
	type Alert,
	Notifier,
	type PushProvider,
} from "../src/notify/index.ts";
import { getUser, type User } from "../src/users/store.ts";
import { type Harness, harness, pairDevice, req, user } from "./helpers.ts";

async function call<T = Record<string, unknown>>(
	h: Harness,
	path: string,
	o: { json?: unknown; token?: string; method?: string } = {},
): Promise<{ status: number; body: T }> {
	const res = await h.app.fetch(
		req(path, {
			method: o.method ?? (o.json === undefined ? "GET" : "POST"),
			token: o.token,
			...(o.json !== undefined
				? {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(o.json),
					}
				: {}),
		}),
	);
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

type Me = {
	user: { name: string };
	language: string | null;
	onboarding: { step: number; steps: number; done: boolean };
};

class CapturePush implements PushProvider {
	readonly name = "capture";
	alerts: { alert: Alert; user: number }[] = [];
	fail = false;
	async send(): Promise<void> {}
	async alert(alert: Alert, u: User): Promise<void> {
		if (this.fail) throw new Error("down");
		this.alerts.push({ alert, user: u.id });
	}
}

describe("setup guide", () => {
	test("starts unfinished, keeps the step, finishes and reopens", async () => {
		const h = harness();
		const { token } = pairDevice(h);
		const me = await call<Me>(h, "/v1/me", { token });
		expect(me.body.onboarding).toEqual({ step: 0, steps: 6, done: false });
		expect(me.body.language).toBeNull();

		const step = await call<
			Me["onboarding"] & { onboarding: Me["onboarding"] }
		>(h, "/v1/me", {
			token,
			method: "PATCH",
			json: { name: "Ägaren", language: "sv", onboardingStep: 3 },
		});
		expect(step.status).toBe(200);
		expect(step.body).toMatchObject({
			name: "Ägaren",
			language: "sv",
			onboarding: { step: 3, done: false },
		});
		const again = await call<Me>(h, "/v1/me", { token });
		expect(again.body).toMatchObject({
			user: { name: "Ägaren" },
			language: "sv",
			onboarding: { step: 3, done: false },
		});

		await call(h, "/v1/me", {
			token,
			method: "PATCH",
			json: { onboardingDone: true, onboardingStep: 0 },
		});
		expect((getUser(h.db, 1) as User).onboarded_at).toBe(h.clock.now);
		const reopened = await call<{ onboarding: Me["onboarding"] }>(h, "/v1/me", {
			token,
			method: "PATCH",
			json: { onboardingDone: false },
		});
		expect(reopened.body.onboarding.done).toBe(false);
	});

	test("bad values change nothing", async () => {
		const h = harness();
		const { token } = pairDevice(h);
		user(h, "Taken");
		for (const json of [
			{ language: "de" },
			{ onboardingStep: 6 },
			{ onboardingStep: -1 },
			{ onboardingStep: 1.5 },
			{ onboardingDone: "yes" },
			{ name: "" },
			{ name: "taken" },
			// A valid step with an invalid name: neither is saved.
			{ onboardingStep: 2, name: "<b>" },
		]) {
			const r = await call(h, "/v1/me", { token, method: "PATCH", json });
			expect(r.status).toBeGreaterThanOrEqual(400);
		}
		const u = getUser(h.db, 1) as User;
		expect(u).toMatchObject({
			name: "owner",
			language: null,
			onboarding_step: 0,
			onboarded_at: null,
		});
	});

	test("a user's guide is their own", async () => {
		const h = harness();
		const a = pairDevice(h);
		const b = pairDevice(h, { user: user(h, "Member") });
		await call(h, "/v1/me", {
			token: b.token,
			method: "PATCH",
			json: { onboardingStep: 4, language: "en" },
		});
		const owner = getUser(h.db, a.user.id) as User;
		expect(owner.onboarding_step).toBe(0);
		expect(owner.language).toBeNull();
	});

	test("the first email sign-in keeps the language it was made in", async () => {
		const h = harness();
		addInvite(h.db, "ny@example.com", 1);
		await call(h, "/v1/signin/email", {
			json: { email: "ny@example.com", lang: "sv" },
		});
		const code = h.mailer.sent[0]?.text.match(/\d{6}/)?.[0];
		const r = await call<{ user: { id: number } }>(h, "/v1/signin/verify", {
			json: { email: "ny@example.com", code, lang: "sv" },
		});
		expect(r.status).toBe(201);
		const u = getUser(h.db, r.body.user.id) as User;
		expect(u.language).toBe("sv");
		expect(u.onboarded_at).toBeNull();
	});
});

describe("test notification", () => {
	test("needs a topic, goes to the user's own channel, reports failures", async () => {
		const push = new CapturePush();
		const h = harness({ notifier: new Notifier([push]) });
		const { token } = pairDevice(h);
		expect(
			(await call(h, "/v1/me/notify-test", { token, method: "POST" })).status,
		).toBe(409);
		await call(h, "/v1/me", {
			token,
			method: "PATCH",
			json: { ntfyUrl: "springbud-test-topic", language: "sv" },
		});
		const ok = await call(h, "/v1/me/notify-test", { token, method: "POST" });
		expect(ok.body).toEqual({ sent: true });
		expect(push.alerts).toEqual([
			{
				user: 1,
				alert: {
					title: "Springbud",
					message: "Notiserna fungerar.",
					path: "/",
				},
			},
		]);
		push.fail = true;
		expect(
			(await call(h, "/v1/me/notify-test", { token, method: "POST" })).status,
		).toBe(502);
	});
});
