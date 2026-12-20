import { describe, expect, test } from "bun:test";
import { openDb } from "../src/db.ts";
import type { NoteView } from "../src/notes/store.ts";
import { NtfyProvider } from "../src/notify/index.ts";
import {
	adoptEnvNtfyUrl,
	createUser,
	getUser,
	normalizeNtfyUrl,
	type User,
} from "../src/users/store.ts";
import {
	type Harness,
	harness,
	pairDevice,
	req,
	testEnv,
	user,
} from "./helpers.ts";

async function api<T = Record<string, unknown>>(
	h: Harness,
	token: string,
	path: string,
	init: { method?: string; json?: unknown } = {},
): Promise<{ status: number; body: T }> {
	const res = await h.app.fetch(
		req(path, {
			method: init.method ?? "GET",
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

describe("ntfy topic", () => {
	test("a bare topic goes to the installation's ntfy server, else ntfy.sh", () => {
		expect(normalizeNtfyUrl("my_topic-42")).toBe("https://ntfy.sh/my_topic-42");
		expect(normalizeNtfyUrl("abc", "https://ntfy.example/owner")).toBe(
			"https://ntfy.example/abc",
		);
		// An http NTFY_URL is never used for topic names.
		expect(normalizeNtfyUrl("abc", "http://ntfy.local/x")).toBe(
			"https://ntfy.sh/abc",
		);
		expect(normalizeNtfyUrl("  ")).toBeNull();
		expect(normalizeNtfyUrl(null)).toBeNull();
	});

	test("a URL must be a public https topic without credentials", () => {
		expect(normalizeNtfyUrl("https://ntfy.example/some/topic")).toBe(
			"https://ntfy.example/some/topic",
		);
		for (const bad of [
			"http://ntfy.sh/topic",
			"https://user:pw@ntfy.sh/topic",
			"https://ntfy.sh/",
			"https://ntfy.sh",
			"https://ntfy.sh/topic?x=1",
			"https://localhost/topic",
			"https://127.0.0.1/topic",
			"https://192.168.0.10/topic",
			"https://10.1.2.3/topic",
			"https://172.20.0.1/topic",
			"https://100.100.1.1/topic",
			"https://169.254.169.254/topic",
			"https://[::1]/topic",
			"javascript:alert(1)",
			"not a topic",
			`https://ntfy.sh/${"x".repeat(400)}`,
		])
			expect(() => normalizeNtfyUrl(bad)).toThrow();
	});
});

describe("own notification settings", () => {
	test("a user sets, sees and clears their own topic; others are unaffected", async () => {
		const h = harness();
		const a = pairDevice(h);
		const b = pairDevice(h, { user: user(h, "Member") });
		const set = await api<{ ntfyUrl: string }>(h, b.token, "/v1/me", {
			method: "PATCH",
			json: { ntfyUrl: "member-topic-123" },
		});
		expect(set.status).toBe(200);
		expect(set.body.ntfyUrl).toBe("https://ntfy.sh/member-topic-123");
		const me = await api<{ ntfyUrl: string | null }>(h, b.token, "/v1/me");
		expect(me.body.ntfyUrl).toBe("https://ntfy.sh/member-topic-123");
		expect(getUser(h.db, a.user.id)?.ntfy_url).toBeNull();
		expect(
			(await api<{ ntfyUrl: string | null }>(h, a.token, "/v1/me")).body
				.ntfyUrl,
		).toBeNull();

		const bad = await api<{ error: string }>(h, b.token, "/v1/me", {
			method: "PATCH",
			json: { ntfyUrl: "http://192.168.0.1/x" },
		});
		expect(bad.status).toBe(400);
		expect(getUser(h.db, b.user.id)?.ntfy_url).toBe(
			"https://ntfy.sh/member-topic-123",
		);
		expect(
			(
				await api(h, b.token, "/v1/me", {
					method: "PATCH",
					json: { ntfyUrl: 42 },
				})
			).status,
		).toBe(400);

		const cleared = await api<{ ntfyUrl: string | null }>(
			h,
			b.token,
			"/v1/me",
			{ method: "PATCH", json: { ntfyUrl: null } },
		);
		expect(cleared.body.ntfyUrl).toBeNull();
		expect(getUser(h.db, b.user.id)?.ntfy_url).toBeNull();
	});

	test("an admin can still set a member's topic, with the same checks", async () => {
		const h = harness();
		const a = pairDevice(h);
		const b = pairDevice(h, { user: user(h, "Member") });
		const ok = await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "PATCH",
			json: { ntfyUrl: "household-xyz" },
		});
		expect(ok.status).toBe(200);
		expect(getUser(h.db, b.user.id)?.ntfy_url).toBe(
			"https://ntfy.sh/household-xyz",
		);
		const bad = await api(h, a.token, `/v1/users/${b.user.id}`, {
			method: "PATCH",
			json: { ntfyUrl: "https://localhost/x" },
		});
		expect(bad.status).toBe(400);
		// A member cannot set someone else's.
		expect(
			(
				await api(h, b.token, `/v1/users/${a.user.id}`, {
					method: "PATCH",
					json: { ntfyUrl: "hijack" },
				})
			).status,
		).toBe(403);
	});
});

describe("NTFY_URL from the environment", () => {
	test("is copied to the first user once and stays theirs to change", () => {
		const db = openDb(":memory:");
		createUser(db, "member");
		const first = () => getUser(db, 1)?.ntfy_url;
		expect(adoptEnvNtfyUrl(db, "")).toBe(false);
		expect(first()).toBeNull();

		expect(adoptEnvNtfyUrl(db, "https://ntfy.example/owner")).toBe(true);
		expect(first()).toBe("https://ntfy.example/owner");
		expect(getUser(db, 2)?.ntfy_url).toBeNull();
		// A restart changes nothing.
		expect(adoptEnvNtfyUrl(db, "https://ntfy.example/owner")).toBe(false);

		// Cleared by the user: a restart does not bring it back.
		db.query("UPDATE users SET ntfy_url = NULL WHERE id = 1").run();
		adoptEnvNtfyUrl(db, "https://ntfy.example/owner");
		expect(first()).toBeNull();

		// A new NTFY_URL does not override the user's own choice...
		db.query(
			"UPDATE users SET ntfy_url = 'https://ntfy.sh/mine' WHERE id = 1",
		).run();
		expect(adoptEnvNtfyUrl(db, "https://ntfy.example/new")).toBe(false);
		expect(first()).toBe("https://ntfy.sh/mine");
	});

	test("a changed NTFY_URL follows when the user kept the copied value", () => {
		const db = openDb(":memory:");
		adoptEnvNtfyUrl(db, "https://ntfy.example/a");
		expect(adoptEnvNtfyUrl(db, "https://ntfy.example/b")).toBe(true);
		expect(getUser(db, 1)?.ntfy_url).toBe("https://ntfy.example/b");
	});
});

describe("ntfy push", () => {
	const note = {
		id: "n1",
		status: "done",
		target: "home",
		summary: "Done it.",
	} as NoteView;

	function provider(env: Record<string, string> = {}) {
		const sent: { url: string; auth: string | null }[] = [];
		const p = new NtfyProvider(testEnv(env), (async (
			url: string,
			init: RequestInit,
		) => {
			sent.push({
				url,
				auth: new Headers(init.headers).get("authorization"),
			});
			return new Response("ok");
		}) as typeof fetch);
		return { p, sent };
	}
	const u = (id: number, ntfy: string | null) =>
		({ id, ntfy_url: ntfy }) as User;

	test("goes only to the user's own topic", async () => {
		const { p, sent } = provider({ NTFY_URL: "https://ntfy.example/owner" });
		await p.send(note, u(1, null));
		await p.send(note, u(2, null));
		expect(sent).toEqual([]);
		await p.send(note, u(2, "https://ntfy.sh/member"));
		expect(sent.map((s) => s.url)).toEqual(["https://ntfy.sh/member"]);
	});

	test("NTFY_TOKEN goes only to the NTFY_URL server", async () => {
		const { p, sent } = provider({
			NTFY_URL: "https://ntfy.example/owner",
			NTFY_TOKEN: "tk_secret",
		});
		await p.send(note, u(1, "https://ntfy.example/owner"));
		await p.send(note, u(2, "https://ntfy.example/other"));
		await p.send(note, u(3, "https://ntfy.sh/elsewhere"));
		expect(sent.map((s) => s.auth)).toEqual([
			"Bearer tk_secret",
			"Bearer tk_secret",
			null,
		]);
	});
});
