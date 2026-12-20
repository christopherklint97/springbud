import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { authenticate } from "../src/auth/tokens.ts";
import { getNote, type NoteView } from "../src/notes/store.ts";
import { RunSlots } from "../src/targets/runner.ts";
import { usageOn } from "../src/users/data.ts";
import { createUser, getUser, UID_BASE } from "../src/users/store.ts";
import {
	fakeM4a,
	type Harness,
	harness,
	pairDevice,
	req,
	toolCall,
	user,
	WEBHOOK,
} from "./helpers.ts";

async function api<T = Record<string, unknown>>(
	h: Harness,
	token: string,
	path: string,
	init: { method?: string; json?: unknown } = {},
): Promise<{ status: number; body: T }> {
	const res = await h.app.fetch(
		req(path, {
			method: init.method ?? (init.json === undefined ? "GET" : "POST"),
			token,
			...(init.json !== undefined
				? {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(init.json),
					}
				: {}),
		}),
	);
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

function note(
	h: Harness,
	token: string,
	transcript: string,
	extra: Record<string, string> = {},
) {
	return api<NoteView & { error?: string }>(h, token, "/v1/notes", {
		json: { transcript, idempotencyKey: crypto.randomUUID(), ...extra },
	});
}

/** The owner (user 1, admin) and a second, ordinary household member. */
function household(opts: Parameters<typeof harness>[0] = {}) {
	const h = harness(opts);
	const a = pairDevice(h);
	const b = pairDevice(h, { user: user(h, "Member") });
	return { h, a, b };
}

async function readEvent(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
	return new TextDecoder().decode((await reader.read()).value);
}

describe("admin: users", () => {
	test("only admins reach /v1/users", async () => {
		const { h, a, b } = household();
		expect((await api(h, b.token, "/v1/users")).status).toBe(403);
		expect(
			(await api(h, b.token, "/v1/users", { json: { name: "X" } })).status,
		).toBe(403);
		expect(
			(await api(h, b.token, `/v1/users/${b.user.id}`, { method: "DELETE" }))
				.status,
		).toBe(403);
		expect((await api(h, a.token, "/v1/users")).status).toBe(200);
	});

	test("create a user, pair their device with the admin's code", async () => {
		const { h, a } = household();
		const created = await api<{
			user: { id: number; uid: number; account: string };
		}>(h, a.token, "/v1/users", { json: { name: "Kid" } });
		expect(created.status).toBe(201);
		const id = created.body.user.id;
		expect(created.body.user.uid).toBe(UID_BASE + id);
		expect(created.body.user.account).toBe(`sb-u${id}`);
		// Without isolation the user's private home and workspace are plain directories.
		const account = h.accounts.account(id);
		expect(existsSync(account.home)).toBe(true);
		expect(existsSync(account.workspace)).toBe(true);

		const dup = await api(h, a.token, "/v1/users", { json: { name: "kid" } });
		expect(dup.status).toBe(409);

		const code = await api<{ code: string; link: string }>(
			h,
			a.token,
			`/v1/users/${id}/pairing`,
			{ json: { name: "Kid's phone" } },
		);
		expect(code.status).toBe(201);
		expect(code.body.link).toBe(
			`https://springbud.example/pair#code=${code.body.code}`,
		);
		const paired = await h.app.fetch(
			req("/v1/pair", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code: code.body.code }),
			}),
		);
		const p = (await paired.json()) as {
			token: string;
			user: { id: number };
			isAdmin: boolean;
		};
		expect(p.user.id).toBe(id);
		expect(p.isAdmin).toBe(false);
		const me = await api<{
			user: { id: number; name: string; isAdmin: boolean };
		}>(h, p.token, "/v1/me");
		expect(me.body.user).toMatchObject({ id, name: "Kid", isAdmin: false });
	});

	test("the admin list shows status, never notes or transcripts", async () => {
		const { h, a, b } = household();
		h.pipeline.stop();
		await note(h, b.token, "Hemlig anteckning om present");
		const list = await api<{ users: Record<string, unknown>[] }>(
			h,
			a.token,
			"/v1/users",
		);
		const text = JSON.stringify(list.body);
		expect(text).not.toContain("Hemlig");
		expect(text).not.toContain(b.token);
		const member = list.body.users.find((u) => u.id === b.user.id);
		expect(member).toMatchObject({
			name: "Member",
			devices: 1,
			isAdmin: false,
		});
		expect(member?.usage).toMatchObject({ notes: 1 });
	});

	test("rename, admin rights and limits", async () => {
		const { h, a, b } = household();
		const id = b.user.id;
		const r = await api<{ user: Record<string, unknown> }>(
			h,
			a.token,
			`/v1/users/${id}`,
			{
				method: "PATCH",
				json: { name: "Kim", isAdmin: true, dailyNotes: 5, dailySpendUsd: 0.5 },
			},
		);
		expect(r.status).toBe(200);
		expect(r.body.user).toMatchObject({
			name: "Kim",
			isAdmin: true,
			limits: { dailyNotes: 5, dailySpendUsd: 0.5 },
		});
		// Now B is an admin too.
		expect((await api(h, b.token, "/v1/users")).status).toBe(200);
		const bad = await api(h, a.token, `/v1/users/${id}`, {
			method: "PATCH",
			json: { dailyNotes: -1 },
		});
		expect(bad.status).toBe(400);
		const badName = await api(h, a.token, `/v1/users/${id}`, {
			method: "PATCH",
			json: { name: "../etc" },
		});
		expect(badName.status).toBe(400);
	});

	test("disabling a user locks out their devices and closes their event stream", async () => {
		const { h, a, b } = household();
		const res = await h.app.fetch(req("/v1/events", { token: b.token }));
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		expect(await readEvent(reader)).toContain(": connected");

		const off = await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "PATCH",
			json: { disabled: true },
		});
		expect(off.status).toBe(200);
		expect((await api(h, b.token, "/v1/me")).status).toBe(401);
		h.events.publish(b.user.id, { id: "n1", status: "done" } as never);
		expect((await reader.read()).done).toBe(true);
		// A disabled user gets no new pairing codes.
		expect(
			(await api(h, a.token, `/v1/users/${b.user.id}/pairing`, { json: {} }))
				.status,
		).toBe(409);

		await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "PATCH",
			json: { disabled: false },
		});
		expect((await api(h, b.token, "/v1/me")).status).toBe(200);
	});

	test("an admin cannot disable or delete themselves, and the last admin stays", async () => {
		const { h, a, b } = household();
		const self = await api(h, a.token, "/v1/users/1", {
			method: "PATCH",
			json: { disabled: true },
		});
		expect(self.status).toBe(409);
		const del = await api(h, a.token, "/v1/users/1", {
			method: "DELETE",
			json: { confirm: "owner" },
		});
		expect(del.status).toBe(409);
		const unadmin = await api(h, a.token, "/v1/users/1", {
			method: "PATCH",
			json: { isAdmin: false },
		});
		expect(unadmin.status).toBe(409);
		expect(getUser(h.db, 1)?.is_admin).toBe(1);
		// With a second admin, the first may step down.
		await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "PATCH",
			json: { isAdmin: true },
		});
		expect(
			(
				await api(h, a.token, "/v1/users/1", {
					method: "PATCH",
					json: { isAdmin: false },
				})
			).status,
		).toBe(200);
	});

	test("deleting a user needs their name and removes everything they own", async () => {
		const { h, a, b } = household();
		h.pipeline.stop();
		const id = b.user.id;
		const form = new FormData();
		form.append("audio", new Blob([fakeM4a()], { type: "audio/mp4" }), "n.m4a");
		const up = await h.app.fetch(
			req("/v1/notes", {
				method: "POST",
				body: form,
				token: b.token,
				headers: { "Idempotency-Key": crypto.randomUUID() },
			}),
		);
		const n = (await up.json()) as NoteView;
		const audio = getNote(h.db, n.id)?.audio_path as string;
		expect(existsSync(audio)).toBe(true);
		await api(h, b.token, "/v1/targets/home/mode", { json: { mode: "daily" } });
		h.db
			.query(
				"INSERT INTO apps (user_id, id, name, url, auth, status, tokens_enc, created_at, updated_at) VALUES (?, 'familjen', 'Familjen', 'https://x.example/mcp', 'oauth', 'connected', 'sealed', 0, 0)",
			)
			.run(id);
		await h.accounts.ensure(b.user);
		const home = h.accounts.account(id).home;
		expect(existsSync(home)).toBe(true);

		const unconfirmed = await api(h, a.token, `/v1/users/${id}`, {
			method: "DELETE",
			json: { confirm: "someone else" },
		});
		expect(unconfirmed.status).toBe(400);
		expect(getUser(h.db, id)).not.toBeNull();

		const del = await api(h, a.token, `/v1/users/${id}`, {
			method: "DELETE",
			json: { confirm: "member" },
		});
		expect(del.status).toBe(200);
		expect(getUser(h.db, id)).toBeNull();
		for (const table of [
			"devices",
			"pairing_codes",
			"notes",
			"apps",
			"app_permissions",
			"user_settings",
			"usage_daily",
			"conversations",
			"oauth_flows",
		])
			expect(
				h.db
					.query(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`)
					.get(id),
			).toEqual({ n: 0 });
		expect(existsSync(audio)).toBe(false);
		expect(existsSync(home)).toBe(false);
		expect(authenticate(h.db, b.token)).toBeNull();
		// The owner's data is untouched.
		expect((await api(h, a.token, "/v1/me")).status).toBe(200);
	});

	test("uids are stable and never handed out again", async () => {
		const { h, a } = household();
		const first = createUser(h.db, "Temp");
		expect(first.unix_uid).toBe(UID_BASE + first.id);
		await api(h, a.token, `/v1/users/${first.id}`, {
			method: "DELETE",
			json: { confirm: "Temp" },
		});
		const next = createUser(h.db, "Temp");
		expect(next.id).toBe(first.id + 1);
		expect(next.unix_uid).toBe(first.unix_uid + 1);
		expect(getUser(h.db, next.id)?.unix_uid).toBe(next.unix_uid);
	});
});

describe("isolation between users", () => {
	test("notes: nobody sees, lists or retries another user's notes", async () => {
		const { h, a, b } = household();
		h.pipeline.stop();
		const mine = await note(h, a.token, "Owner's note");
		const theirs = await note(h, b.token, "Member's note");
		const listB = await api<{ notes: NoteView[] }>(h, b.token, "/v1/notes");
		expect(listB.body.notes.map((n) => n.id)).toEqual([theirs.body.id]);
		const listA = await api<{ notes: NoteView[] }>(h, a.token, "/v1/notes");
		// Even an admin's history is their own.
		expect(listA.body.notes.map((n) => n.id)).toEqual([mine.body.id]);
		expect((await api(h, b.token, `/v1/notes/${mine.body.id}`)).status).toBe(
			404,
		);
		expect((await api(h, a.token, `/v1/notes/${theirs.body.id}`)).status).toBe(
			404,
		);
		expect(
			(await api(h, b.token, `/v1/notes/${mine.body.id}/retry`, { json: {} }))
				.status,
		).toBe(404);
		expect(
			(await api(h, a.token, `/v1/notes/${theirs.body.id}/retry`, { json: {} }))
				.status,
		).toBe(404);
	});

	test("the same idempotency key on two users' devices makes two notes", async () => {
		const { h, a, b } = household();
		h.pipeline.stop();
		const key = crypto.randomUUID();
		const one = await note(h, a.token, "x", { idempotencyKey: key });
		const two = await note(h, b.token, "y", { idempotencyKey: key });
		expect(two.status).toBe(202);
		expect(two.body.id).not.toBe(one.body.id);
	});

	test("event streams carry only the user's own notes", async () => {
		const { h, a, b } = household();
		h.pipeline.stop();
		const res = await h.app.fetch(req("/v1/events", { token: b.token }));
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		expect(await readEvent(reader)).toContain(": connected");
		const mine = await note(h, a.token, "Owner's secret");
		const theirs = await note(h, b.token, "Member's");
		const event = await readEvent(reader);
		expect(event).toContain(theirs.body.id);
		expect(event).not.toContain(mine.body.id);
		expect(event).not.toContain("Owner's secret");
		await reader.cancel();
	});

	test("approvals: the owner or an admin; another member gets 404", async () => {
		const { h, a, b } = household({
			targets: [{ ...WEBHOOK, approval: "always" }],
		});
		const c = pairDevice(h, { user: user(h, "Third") });
		h.model.route = () => ({
			content: null,
			toolCalls: [
				toolCall("handoff_home", {
					instruction: "Tänd lampan",
					risk: "none",
					risk_reason: "Light.",
				}),
			],
		});
		const n1 = await note(h, b.token, "Tänd lampan");
		const n2 = await note(h, b.token, "Tänd lampan igen");
		await h.pipeline.idle();
		expect(getNote(h.db, n1.body.id)?.status).toBe("needs_approval");

		for (const action of ["approve", "reject"])
			expect(
				(
					await api(h, c.token, `/v1/notes/${n1.body.id}/${action}`, {
						json: {},
					})
				).status,
			).toBe(404);
		expect(getNote(h.db, n1.body.id)?.status).toBe("needs_approval");

		// The owner approves their own note.
		const own = await api<NoteView>(
			h,
			b.token,
			`/v1/notes/${n1.body.id}/approve`,
			{
				json: {},
			},
		);
		expect(own.status).toBe(202);
		expect(own.body.transcript).toBe("Tänd lampan");
		// An admin may decide too, but sees only the outcome, not the note.
		const byAdmin = await api(h, a.token, `/v1/notes/${n2.body.id}/reject`, {
			json: {},
		});
		expect(byAdmin.status).toBe(202);
		expect(byAdmin.body).toEqual({ id: n2.body.id, status: "rejected" });
		await h.pipeline.idle();
		// The run happened as the note's owner.
		expect(h.runner.inputs[0]?.user.id).toBe(b.user.id);
	});

	test("devices: a user lists and revokes only their own", async () => {
		const { h, a, b } = household();
		const list = await api<{ devices: { id: string }[] }>(
			h,
			b.token,
			"/v1/devices",
		);
		expect(list.body.devices.map((d) => d.id)).toEqual([b.device.id]);
		const del = await api(h, b.token, `/v1/devices/${a.device.id}`, {
			method: "DELETE",
		});
		expect(del.status).toBe(404);
		// Not even an admin revokes another user's device here.
		const byAdmin = await api(h, a.token, `/v1/devices/${b.device.id}`, {
			method: "DELETE",
		});
		expect(byAdmin.status).toBe(404);
		expect((await api(h, a.token, "/v1/me")).status).toBe(200);
		expect((await api(h, b.token, "/v1/me")).status).toBe(200);
	});

	test("/v1/me shows who you are", async () => {
		const { h, a, b } = household();
		const me = await api<{ user: Record<string, unknown>; isAdmin: boolean }>(
			h,
			b.token,
			"/v1/me",
		);
		expect(me.body.user).toMatchObject({
			id: b.user.id,
			name: "Member",
			isAdmin: false,
			account: `sb-u${b.user.id}`,
		});
		expect(me.body.isAdmin).toBe(false);
		expect(
			((await api(h, a.token, "/v1/me")).body.user as { isAdmin: boolean })
				.isAdmin,
		).toBe(true);
	});

	test("targets: enabled state and mode are per user", async () => {
		const { h, a, b } = household();
		const off = await api(h, b.token, "/v1/targets/home/enabled", {
			json: { enabled: false },
		});
		expect(off.status).toBe(200);
		await api(h, b.token, "/v1/targets/home/mode", { json: { mode: "daily" } });
		type T = { targets: { id: string; enabled: boolean; mode: string }[] };
		expect(
			(await api<T>(h, b.token, "/v1/targets")).body.targets[0],
		).toMatchObject({ id: "home", enabled: false, mode: "daily" });
		expect(
			(await api<T>(h, a.token, "/v1/targets")).body.targets[0],
		).toMatchObject({ id: "home", enabled: true, mode: "recent" });

		// A turned-off target cannot be asked for, and the router is not offered it.
		const asked = await note(h, b.token, "Tänd lampan", { target: "home" });
		expect(asked.status).toBe(400);
		await note(h, b.token, "Tänd lampan");
		await h.pipeline.idle();
		const routed = h.model.calls.filter((c) => c.user !== "[audio]").at(-1);
		expect(routed?.tools.some((t) => t.startsWith("handoff_"))).toBe(false);
		await note(h, a.token, "Tänd lampan");
		await h.pipeline.idle();
		expect(h.model.calls.at(-1)?.tools).toContain("handoff_home");
	});
});

describe("caps and concurrency", () => {
	test("daily note limit: 429 on new notes and retries; a per-user override", async () => {
		const { h, a, b } = household({ env: { DAILY_NOTE_LIMIT: "2" } });
		h.runner.fail = "boom";
		h.model.route = () => ({
			content: null,
			toolCalls: [
				toolCall("handoff_home", {
					instruction: "x",
					risk: "none",
					risk_reason: "x",
				}),
			],
		});
		const first = await note(h, b.token, "one");
		expect((await note(h, b.token, "two")).status).toBe(202);
		const third = await note(h, b.token, "three");
		expect(third.status).toBe(429);
		expect(third.body.error).toBe("quota_exceeded");
		await h.pipeline.idle();
		expect(getNote(h.db, first.body.id)?.status).toBe("failed");
		const retry = await api(h, b.token, `/v1/notes/${first.body.id}/retry`, {
			json: {},
		});
		expect(retry.status).toBe(429);
		// Other users have their own count.
		expect((await note(h, a.token, "owner")).status).toBe(202);
		// The admin raises this user's limit.
		await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "PATCH",
			json: { dailyNotes: 3 },
		});
		expect((await note(h, b.token, "three")).status).toBe(202);
		// 0 means no cap.
		await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "PATCH",
			json: { dailyNotes: 0 },
		});
		expect((await note(h, b.token, "four")).status).toBe(202);
	});

	test("the spend limit counts the router's reported cost per user", async () => {
		const { h, a, b } = household({ env: { DAILY_SPEND_LIMIT_USD: "0.01" } });
		h.model.route = () => ({ content: "Noon.", toolCalls: [], costUsd: 0.02 });
		expect((await note(h, b.token, "Vad är klockan?")).status).toBe(202);
		await h.pipeline.idle();
		const day = new Date(h.clock.now).toISOString().slice(0, 10);
		expect(usageOn(h.db, b.user.id, day).costUsd).toBeCloseTo(0.02);
		expect(usageOn(h.db, a.user.id, day).costUsd).toBe(0);
		const over = await note(h, b.token, "Och nu?");
		expect(over.status).toBe(429);
		expect(over.body.error).toBe("quota_exceeded");
		expect((await note(h, a.token, "Owner")).status).toBe(202);
	});

	test("the hand-off carries the note owner's user and agent account", async () => {
		const { h, b } = household();
		h.model.route = () => ({
			content: null,
			toolCalls: [
				toolCall("handoff_home", {
					instruction: "Tänd",
					risk: "none",
					risk_reason: "x",
				}),
			],
		});
		await note(h, b.token, "Tänd lampan");
		await h.pipeline.idle();
		const u = h.runner.inputs[0]?.user;
		expect(u?.id).toBe(b.user.id);
		expect(u?.name).toBe("Member");
		expect(u?.account).toEqual(h.accounts.account(b.user.id));
		expect(u?.account.name).toBe(`sb-u${b.user.id}`);
	});

	test("one run per user at a time, and a global cap on CLI runs", async () => {
		const slots = new RunSlots(2);
		let running = 0;
		let peak = 0;
		const perUser = new Map<number, number>();
		let perUserPeak = 0;
		const release: (() => void)[] = [];
		const job = (uid: number) =>
			slots.run(uid, true, async () => {
				running++;
				perUser.set(uid, (perUser.get(uid) ?? 0) + 1);
				peak = Math.max(peak, running);
				perUserPeak = Math.max(perUserPeak, perUser.get(uid) ?? 0);
				await new Promise<void>((r) => release.push(r));
				running--;
				perUser.set(uid, (perUser.get(uid) ?? 0) - 1);
			});
		let done = 0;
		const all = [job(1), job(1), job(2), job(3), job(3)].map((p) =>
			p.then(() => done++),
		);
		for (let i = 0; i < 100 && done < all.length; i++) {
			await Bun.sleep(1);
			release.shift()?.();
		}
		await Promise.all(all);
		expect(peak).toBe(2);
		expect(perUserPeak).toBe(1);

		// Webhook hand-offs take the user's turn but no CLI slot.
		const hooks = new RunSlots(1);
		let both = false;
		let inCli = false;
		let unblock = () => {};
		const cli = hooks.run(1, true, async () => {
			inCli = true;
			await new Promise<void>((r) => {
				unblock = r;
			});
		});
		await Bun.sleep(1);
		await hooks.run(2, false, async () => {
			both = inCli;
		});
		unblock();
		await cli;
		expect(both).toBe(true);
	});
});
