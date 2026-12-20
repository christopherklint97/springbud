import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	addInvite,
	approveAccessRequest,
	CODE_TTL_MS,
	consumeEmailCode,
	createEmailCode,
	denyAccessRequest,
	listAccessRequests,
	listInvites,
	MAX_CODE_ATTEMPTS,
	nameFromEmail,
	normalizeEmail,
	recordAccessRequest,
	validEmail,
} from "../src/auth/email.ts";
import { openDb } from "../src/db.ts";
import {
	FileMailer,
	type Mail,
	mailerFromEnv,
	ResendMailer,
} from "../src/email/mailer.ts";
import {
	type Alert,
	Notifier,
	type PushProvider,
} from "../src/notify/index.ts";
import { getUser, type User } from "../src/users/store.ts";
import { type Harness, harness, pairDevice, req, testEnv } from "./helpers.ts";

const T0 = Date.parse("2026-12-20T12:00:00Z");

/** A request from a given client address (the server object only answers requestIP). */
async function call<T = Record<string, unknown>>(
	h: Harness,
	path: string,
	o: { json?: unknown; token?: string; ip?: string; method?: string } = {},
): Promise<{ status: number; body: T; text: string }> {
	const server = {
		requestIP: () => ({ address: o.ip ?? "203.0.113.1", family: "IPv4" }),
	} as never;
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
		server,
	);
	const text = await res.text();
	return {
		status: res.status,
		body: (text ? JSON.parse(text) : {}) as T,
		text,
	};
}

function codeIn(mail: Mail | undefined): string {
	const m = mail?.text.match(/\b(\d{6})\b/);
	if (!m) throw new Error("no code in the mail");
	return m[1] as string;
}

class CapturePush implements PushProvider {
	readonly name = "capture";
	alerts: { alert: Alert; user: number }[] = [];
	async send(): Promise<void> {}
	async alert(alert: Alert, user: User): Promise<void> {
		this.alerts.push({ alert, user: user.id });
	}
}

function setup() {
	const push = new CapturePush();
	const h = harness({ notifier: new Notifier([push]) });
	h.clock.now = T0;
	const admin = pairDevice(h);
	return { h, push, admin };
}

describe("addresses", () => {
	test("normalised and checked", () => {
		expect(normalizeEmail("  Anna.B@Example.COM ")).toBe("anna.b@example.com");
		expect(validEmail("anna@example.com")).toBe(true);
		for (const bad of ["", "anna", "anna@", "@example.com", "a b@example.com"])
			expect(validEmail(bad)).toBe(false);
		expect(validEmail("a@b..com")).toBe(false);
		expect(validEmail(`${"a".repeat(65)}@example.com`)).toBe(false);
	});

	test("a free user name from the local part", () => {
		const db = openDb(":memory:");
		expect(nameFromEmail(db, "anna.b+x@example.com")).toBe("anna.bx");
		expect(nameFromEmail(db, "owner@example.com")).toBe("owner-2");
		expect(nameFromEmail(db, "...@example.com")).toBe("user");
	});
});

describe("one-time codes", () => {
	test("hashed, single use", () => {
		const db = openDb(":memory:");
		const code = createEmailCode(db, "a@example.com", "signin", null, T0);
		expect(code).toMatch(/^\d{6}$/);
		const dump = JSON.stringify(db.query("SELECT * FROM email_codes").all());
		expect(dump).not.toContain(code);
		expect(
			consumeEmailCode(db, "a@example.com", "signin", code, null, T0 + 1000),
		).toBe(true);
		expect(
			consumeEmailCode(db, "a@example.com", "signin", code, null, T0 + 2000),
		).toBe(false);
	});

	test("expires after 10 minutes", () => {
		const db = openDb(":memory:");
		const code = createEmailCode(db, "a@example.com", "signin", null, T0);
		expect(
			consumeEmailCode(
				db,
				"a@example.com",
				"signin",
				code,
				null,
				T0 + CODE_TTL_MS + 1,
			),
		).toBe(false);
	});

	test("at most 5 attempts, malformed ones included", () => {
		const db = openDb(":memory:");
		const code = createEmailCode(db, "a@example.com", "signin", null, T0);
		const wrong = code === "000000" ? "111111" : "000000";
		consumeEmailCode(db, "a@example.com", "signin", "nope", null, T0);
		for (let i = 1; i < MAX_CODE_ATTEMPTS; i++)
			expect(
				consumeEmailCode(db, "a@example.com", "signin", wrong, null, T0),
			).toBe(false);
		// The right code no longer works: the attempts are used up.
		expect(
			consumeEmailCode(db, "a@example.com", "signin", code, null, T0),
		).toBe(false);
	});

	test("a new code replaces the old one; codes are bound to address, purpose and user", () => {
		const db = openDb(":memory:");
		const first = createEmailCode(db, "a@example.com", "signin", null, T0);
		const second = createEmailCode(db, "a@example.com", "signin", null, T0);
		if (first !== second)
			expect(
				consumeEmailCode(db, "a@example.com", "signin", first, null, T0),
			).toBe(false);
		expect(
			consumeEmailCode(db, "b@example.com", "signin", second, null, T0),
		).toBe(false);
		expect(
			consumeEmailCode(db, "a@example.com", "verify", second, null, T0),
		).toBe(false);
		const v = createEmailCode(db, "a@example.com", "verify", 1, T0);
		expect(consumeEmailCode(db, "a@example.com", "verify", v, 2, T0)).toBe(
			false,
		);
		expect(consumeEmailCode(db, "a@example.com", "verify", v, 1, T0)).toBe(
			true,
		);
	});
});

describe("invites and requests", () => {
	test("approve adds to the invite list; deny keeps it quiet", () => {
		const db = openDb(":memory:");
		expect(recordAccessRequest(db, "x@example.com", T0)).toBe("new");
		expect(recordAccessRequest(db, "x@example.com", T0 + 1)).toBe("repeat");
		expect(listAccessRequests(db)).toMatchObject([
			{ email: "x@example.com", count: 2 },
		]);
		expect(approveAccessRequest(db, " X@example.com", 1, T0)).toBe(true);
		expect(listAccessRequests(db)).toEqual([]);
		expect(listInvites(db).map((i) => i.email)).toEqual(["x@example.com"]);

		recordAccessRequest(db, "y@example.com", T0);
		expect(denyAccessRequest(db, "y@example.com", T0)).toBe(true);
		expect(listAccessRequests(db)).toEqual([]);
		expect(recordAccessRequest(db, "y@example.com", T0)).toBe("denied");
		expect(approveAccessRequest(db, "y@example.com", 1, T0)).toBe(false);
		// An admin can still invite a denied address explicitly.
		expect(addInvite(db, "y@example.com", 1, T0).added).toBe(true);
	});
});

describe("email sign-in over HTTP", () => {
	test("the same answer for invited, registered, waiting, denied, disabled and unknown addresses", async () => {
		const { h, push, admin } = setup();
		await call(h, "/v1/invites", {
			token: admin.token,
			json: { email: "Invited@Example.com" },
		});
		const member = await call<{ token: string }>(h, "/v1/signin/email", {
			json: { email: "invited@example.com" },
		});
		expect(member.status).toBe(202);
		const reg = await call<{ token: string }>(h, "/v1/signin/verify", {
			json: { email: "invited@example.com", code: codeIn(h.mailer.sent[0]) },
		});
		expect(reg.status).toBe(201);
		// A disabled user, a denied and a waiting request.
		await call(h, "/v1/invites", {
			token: admin.token,
			json: { email: "gone@example.com" },
		});
		await call(h, "/v1/signin/email", { json: { email: "gone@example.com" } });
		const gone = await call<{ user: { id: number } }>(h, "/v1/signin/verify", {
			json: { email: "gone@example.com", code: codeIn(h.mailer.sent.at(-1)) },
		});
		await call(h, `/v1/users/${gone.body.user.id}`, {
			token: admin.token,
			method: "PATCH",
			json: { disabled: true },
		});
		recordAccessRequest(h.db, "waiting@example.com", T0);
		recordAccessRequest(h.db, "denied@example.com", T0);
		denyAccessRequest(h.db, "denied@example.com", T0);
		addInvite(h.db, "new@example.com", 1, T0);

		const sentBefore = h.mailer.sent.length;
		const answers: { status: number; text: string }[] = [];
		for (const email of [
			"new@example.com", // invited, not yet joined
			"invited@example.com", // registered
			"waiting@example.com", // request waiting
			"denied@example.com",
			"gone@example.com", // disabled user
			"stranger@example.com", // unknown
		]) {
			const r = await call(h, "/v1/signin/email", {
				json: { email, lang: "sv" },
				ip: `198.51.100.${answers.length + 1}`,
			});
			answers.push({ status: r.status, text: r.text });
		}
		for (const a of answers)
			expect(a).toEqual(answers[0] as (typeof answers)[0]);
		expect(answers[0]?.status).toBe(202);
		await Bun.sleep(0);
		// Codes went only to the invited and the registered address, in Swedish.
		const to = h.mailer.sent.slice(sentBefore).map((m) => m.to);
		expect(to).toEqual(["new@example.com", "invited@example.com"]);
		expect(h.mailer.sent.at(-1)?.subject).toContain("är din Springbud-kod");
		// The unknown address is now a request; the admin was told once, without the address.
		expect(listAccessRequests(h.db).map((r) => r.email)).toEqual([
			"waiting@example.com",
			"stranger@example.com",
		]);
		expect(push.alerts).toHaveLength(1);
		expect(push.alerts[0]?.user).toBe(admin.user.id);
		expect(JSON.stringify(push.alerts)).not.toContain("stranger");
	});

	test("invite → code → a new user with their own account and a working device token", async () => {
		const { h, admin } = setup();
		const list = await call<{ invites: { email: string; joined: boolean }[] }>(
			h,
			"/v1/invites",
			{ token: admin.token, json: { email: " Anna@Example.com " } },
		);
		expect(list.body.invites).toEqual([
			expect.objectContaining({ email: "anna@example.com", joined: false }),
		]);
		await call(h, "/v1/signin/email", { json: { email: "ANNA@example.com" } });
		const code = codeIn(h.mailer.sent[0]);
		expect(h.mailer.sent[0]?.to).toBe("anna@example.com");

		const wrong = await call(h, "/v1/signin/verify", {
			json: {
				email: "anna@example.com",
				code: code === "000000" ? "999999" : "000000",
			},
		});
		expect(wrong.status).toBe(400);
		const ok = await call<{
			token: string;
			user: { id: number; name: string };
			created: boolean;
			isAdmin: boolean;
		}>(h, "/v1/signin/verify", {
			json: { email: "anna@example.com", code, name: "iPhone (web)" },
		});
		expect(ok.status).toBe(201);
		expect(ok.body).toMatchObject({
			created: true,
			isAdmin: false,
			user: { name: "anna" },
		});
		const u = getUser(h.db, ok.body.user.id) as User;
		expect(u.email).toBe("anna@example.com");
		expect(u.unix_uid).toBe(20000 + u.id);
		expect(existsSync(h.accounts.account(u.id).home)).toBe(true);
		const me = await call<{ user: { id: number }; email: string }>(
			h,
			"/v1/me",
			{ token: ok.body.token },
		);
		expect(me.body.user.id).toBe(u.id);
		expect(me.body.email).toBe("anna@example.com");

		// The code is used up; signing in again reuses the same user.
		expect(
			(
				await call(h, "/v1/signin/verify", {
					json: { email: "anna@example.com", code },
				})
			).status,
		).toBe(400);
		await call(h, "/v1/signin/email", { json: { email: "anna@example.com" } });
		const again = await call<{ user: { id: number }; created: boolean }>(
			h,
			"/v1/signin/verify",
			{ json: { email: "anna@example.com", code: codeIn(h.mailer.sent[1]) } },
		);
		expect(again.body).toMatchObject({ created: false, user: { id: u.id } });
		const joined = await call<{ invites: { joined: boolean }[] }>(
			h,
			"/v1/invites",
			{ token: admin.token },
		);
		expect(joined.body.invites[0]?.joined).toBe(true);

		// Deleting the user also removes their invite.
		await call(h, `/v1/users/${u.id}`, {
			token: admin.token,
			method: "DELETE",
			json: { confirm: "anna" },
		});
		expect(listInvites(h.db)).toEqual([]);
	});

	test("request → one-tap approve → sign in", async () => {
		const { h, admin } = setup();
		await call(h, "/v1/signin/email", { json: { email: "bo@example.com" } });
		expect(h.mailer.sent).toHaveLength(0);
		const pending = await call<{ requests: { email: string }[] }>(
			h,
			"/v1/invites",
			{ token: admin.token },
		);
		expect(pending.body.requests.map((r) => r.email)).toEqual([
			"bo@example.com",
		]);
		// A code can not be guessed into an account before the approval.
		expect(
			(
				await call(h, "/v1/signin/verify", {
					json: { email: "bo@example.com", code: "123456" },
				})
			).status,
		).toBe(400);
		const approved = await call<{
			invites: { email: string }[];
			requests: unknown[];
		}>(h, "/v1/invites/approve", {
			token: admin.token,
			json: { email: "bo@example.com" },
		});
		expect(approved.body.requests).toEqual([]);
		expect(approved.body.invites.map((i) => i.email)).toEqual([
			"bo@example.com",
		]);
		await call(h, "/v1/signin/email", { json: { email: "bo@example.com" } });
		const ok = await call(h, "/v1/signin/verify", {
			json: { email: "bo@example.com", code: codeIn(h.mailer.sent[0]) },
		});
		expect(ok.status).toBe(201);
	});

	test("an invite removed after the code was sent creates no account", async () => {
		const { h, admin } = setup();
		addInvite(h.db, "late@example.com", 1, T0);
		await call(h, "/v1/signin/email", { json: { email: "late@example.com" } });
		await call(h, "/v1/invites/remove", {
			token: admin.token,
			json: { email: "late@example.com" },
		});
		const r = await call(h, "/v1/signin/verify", {
			json: { email: "late@example.com", code: codeIn(h.mailer.sent[0]) },
		});
		expect(r.status).toBe(400);
		expect(h.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({
			n: 1,
		});
	});

	test("only admins manage invites", async () => {
		const { h } = setup();
		addInvite(h.db, "m@example.com", 1, T0);
		await call(h, "/v1/signin/email", { json: { email: "m@example.com" } });
		const m = await call<{ token: string }>(h, "/v1/signin/verify", {
			json: { email: "m@example.com", code: codeIn(h.mailer.sent[0]) },
		});
		for (const [path, json] of [
			["/v1/invites", undefined],
			["/v1/invites", { email: "z@example.com" }],
			["/v1/invites/approve", { email: "z@example.com" }],
		] as const)
			expect((await call(h, path, { token: m.body.token, json })).status).toBe(
				403,
			);
	});

	test("rate limits: per address, per IP and wrong codes per IP", async () => {
		const { h } = setup();
		const statuses: number[] = [];
		for (let i = 0; i < 6; i++)
			statuses.push(
				(
					await call(h, "/v1/signin/email", {
						json: { email: "flood@example.com" },
						ip: `198.51.100.${i + 1}`,
					})
				).status,
			);
		expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);

		const perIp: number[] = [];
		for (let i = 0; i < 11; i++)
			perIp.push(
				(
					await call(h, "/v1/signin/email", {
						json: { email: `p${i}@example.com` },
						ip: "192.0.2.7",
					})
				).status,
			);
		expect(perIp.slice(0, 10).every((s) => s === 202)).toBe(true);
		expect(perIp[10]).toBe(429);

		const wrong: number[] = [];
		for (let i = 0; i < 21; i++)
			wrong.push(
				(
					await call(h, "/v1/signin/verify", {
						json: { email: "x@example.com", code: "123456" },
						ip: "192.0.2.9",
					})
				).status,
			);
		expect(wrong.slice(0, 20).every((s) => s === 400)).toBe(true);
		expect(wrong[20]).toBe(429);
		// The window passes.
		h.clock.now += 60 * 60_000 + 1;
		expect(
			(
				await call(h, "/v1/signin/email", {
					json: { email: "flood@example.com" },
				})
			).status,
		).toBe(202);
	});

	test("a signed-in user confirms their own address, then signs in with it", async () => {
		const { h, admin } = setup();
		const sent = await call(h, "/v1/me/email", {
			token: admin.token,
			json: { email: "Owner@Example.com" },
		});
		expect(sent.status).toBe(202);
		const code = codeIn(h.mailer.sent[0]);
		const bad = await call(h, "/v1/me/email/verify", {
			token: admin.token,
			json: { email: "owner@example.com", code: "x" },
		});
		expect(bad.status).toBe(400);
		const ok = await call<{ email: string }>(h, "/v1/me/email/verify", {
			token: admin.token,
			json: { email: "owner@example.com", code },
		});
		expect(ok.body.email).toBe("owner@example.com");
		await call(h, "/v1/signin/email", { json: { email: "owner@example.com" } });
		const signed = await call<{ user: { id: number }; isAdmin: boolean }>(
			h,
			"/v1/signin/verify",
			{ json: { email: "owner@example.com", code: codeIn(h.mailer.sent[1]) } },
		);
		expect(signed.body).toMatchObject({ user: { id: 1 }, isAdmin: true });

		// Another user cannot take the address: no code is sent.
		addInvite(h.db, "m@example.com", 1, T0);
		await call(h, "/v1/signin/email", { json: { email: "m@example.com" } });
		const m = await call<{ token: string }>(h, "/v1/signin/verify", {
			json: { email: "m@example.com", code: codeIn(h.mailer.sent[2]) },
		});
		const before = h.mailer.sent.length;
		const take = await call(h, "/v1/me/email", {
			token: m.body.token,
			json: { email: "owner@example.com" },
		});
		expect(take.status).toBe(202);
		expect(h.mailer.sent.length).toBe(before);

		const cleared = await call<{ email: null }>(h, "/v1/me/email", {
			token: admin.token,
			method: "DELETE",
		});
		expect(cleared.body.email).toBeNull();
	});

	test("without a mailer, email sign-in is off and pairing still works", async () => {
		const h = harness({ mailer: null });
		expect((await call(h, "/v1/signin")).body).toEqual({ email: false });
		expect(
			(await call(h, "/v1/signin/email", { json: { email: "a@example.com" } }))
				.status,
		).toBe(503);
		const { token } = pairDevice(h);
		expect((await call(h, "/v1/me", { token })).status).toBe(200);
	});
});

describe("mailers", () => {
	test("NODE_ENV=test never uses Resend", () => {
		const env = testEnv({
			RESEND_API_KEY: "re_test",
			EMAIL_FROM: "Springbud <springbud@example.com>",
		});
		expect(mailerFromEnv(env, "test")).toBeInstanceOf(FileMailer);
		expect(mailerFromEnv(env, "production")).toBeInstanceOf(ResendMailer);
		expect(mailerFromEnv(testEnv(), "production")).toBeNull();
	});

	test("the outbox file is mode 600", async () => {
		const env = testEnv();
		const m = mailerFromEnv(env, "test") as FileMailer;
		await m.send({ to: "a@example.com", subject: "s", text: "t", html: "h" });
		expect(m.path).toBe(join(env.DATA_DIR, "outbox.jsonl"));
		expect(statSync(m.path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(m.path, "utf8"))).toMatchObject({
			to: "a@example.com",
		});
	});

	test("Resend errors keep only the error name", async () => {
		const fake = (async () =>
			new Response(
				JSON.stringify({
					name: "validation_error",
					message: "bad recipient a@example.com",
				}),
				{ status: 422 },
			)) as unknown as typeof fetch;
		const m = new ResendMailer("re_x", "S <s@example.com>", fake);
		const err = await m
			.send({ to: "a@example.com", subject: "s", text: "t", html: "h" })
			.catch((e: Error) => e);
		expect((err as Error).message).toBe("Resend HTTP 422 (validation_error)");
	});
});
