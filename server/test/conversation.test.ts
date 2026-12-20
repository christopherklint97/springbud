import { describe, expect, test } from "bun:test";
import { openDb } from "../src/db.ts";
import {
	effectiveMode,
	localDate,
	recordConversation,
	resetConversations,
	resolveConversation,
	setModeOverride,
} from "../src/targets/conversation.ts";
import { WEBHOOK } from "./helpers.ts";

const T0 = Date.parse("2026-12-20T12:00:00Z");
const opts = (now: number) => ({
	now,
	timeZone: "Europe/Stockholm",
	recentWindowMinutes: 15,
});

describe("conversation mode → session", () => {
	test("new: a fresh conversation every note", () => {
		const db = openDb(":memory:");
		const a = resolveConversation(db, 1, "cc", "new", "note-a", opts(T0));
		recordConversation(db, 1, "cc", a.key, "s-a", T0);
		const b = resolveConversation(
			db,
			1,
			"cc",
			"new",
			"note-b",
			opts(T0 + 1000),
		);
		expect(a).toEqual({ key: "new:note-a", sessionRef: null });
		expect(b).toEqual({ key: "new:note-b", sessionRef: null });
	});

	test("single: one conversation, its session reused", () => {
		const db = openDb(":memory:");
		const first = resolveConversation(db, 1, "cc", "single", "n1", opts(T0));
		expect(first).toEqual({ key: "single", sessionRef: null });
		recordConversation(db, 1, "cc", first.key, "sess-1", T0);
		const later = resolveConversation(
			db,
			1,
			"cc",
			"single",
			"n2",
			opts(T0 + 30 * 86_400_000),
		);
		expect(later).toEqual({ key: "single", sessionRef: "sess-1" });
	});

	test("recent: continue within 15 minutes of the last note, else start over", () => {
		const db = openDb(":memory:");
		const a = resolveConversation(db, 1, "cc", "recent", "n1", opts(T0));
		expect(a).toEqual({ key: "recent:n1", sessionRef: null });
		recordConversation(db, 1, "cc", a.key, "sess-a", T0);

		const b = resolveConversation(
			db,
			1,
			"cc",
			"recent",
			"n2",
			opts(T0 + 14 * 60_000),
		);
		expect(b).toEqual({ key: "recent:n1", sessionRef: "sess-a" });
		recordConversation(db, 1, "cc", b.key, "sess-a", T0 + 14 * 60_000);

		// The window counts from the last use, so a chain of notes keeps the conversation.
		const c = resolveConversation(
			db,
			1,
			"cc",
			"recent",
			"n3",
			opts(T0 + 28 * 60_000),
		);
		expect(c.sessionRef).toBe("sess-a");

		const d = resolveConversation(
			db,
			1,
			"cc",
			"recent",
			"n4",
			opts(T0 + 60 * 60_000),
		);
		expect(d).toEqual({ key: "recent:n4", sessionRef: null });

		// Other targets are separate.
		expect(
			resolveConversation(db, 1, "codex", "recent", "n5", opts(T0)).sessionRef,
		).toBeNull();
	});

	test("daily: one conversation per local calendar day", () => {
		const db = openDb(":memory:");
		// 23:30 UTC on 20 Dec is already 21 Dec in Stockholm.
		const late = Date.parse("2026-12-20T23:30:00Z");
		expect(localDate(new Date(late), "Europe/Stockholm")).toBe("2026-12-21");
		const a = resolveConversation(db, 1, "cc", "daily", "n1", opts(T0));
		expect(a.key).toBe("daily:2026-12-20");
		recordConversation(db, 1, "cc", a.key, "sess-day1", T0);
		expect(
			resolveConversation(db, 1, "cc", "daily", "n2", opts(T0 + 3_600_000))
				.sessionRef,
		).toBe("sess-day1");
		const next = resolveConversation(db, 1, "cc", "daily", "n3", opts(late));
		expect(next).toEqual({ key: "daily:2026-12-21", sessionRef: null });
	});

	test("mode override and reset", () => {
		const db = openDb(":memory:");
		expect(effectiveMode(db, 1, WEBHOOK)).toBe("recent");
		setModeOverride(db, 1, WEBHOOK.id, "daily");
		expect(effectiveMode(db, 1, WEBHOOK)).toBe("daily");
		recordConversation(db, 1, "home", "single", "s", T0);
		expect(resetConversations(db, 1, "home")).toBe(1);
		expect(
			resolveConversation(db, 1, "home", "single", "n", opts(T0)).sessionRef,
		).toBeNull();
	});

	test("conversations and settings are per user", () => {
		const db = openDb(":memory:");
		db.query(
			"INSERT INTO users (id, name, is_admin, unix_uid, created_at) VALUES (2, 'other', 0, 20002, 0)",
		).run();
		const a = resolveConversation(db, 1, "cc", "single", "n1", opts(T0));
		recordConversation(db, 1, "cc", a.key, "sess-user1", T0);
		expect(
			resolveConversation(db, 2, "cc", "single", "n2", opts(T0)).sessionRef,
		).toBeNull();
		expect(
			resolveConversation(db, 1, "cc", "single", "n3", opts(T0)).sessionRef,
		).toBe("sess-user1");
		setModeOverride(db, 2, WEBHOOK.id, "new");
		expect(effectiveMode(db, 1, WEBHOOK)).toBe("recent");
		expect(effectiveMode(db, 2, WEBHOOK)).toBe("new");
		// Resetting one user's conversations leaves the other's alone.
		expect(resetConversations(db, 2, "cc")).toBe(0);
		expect(
			resolveConversation(db, 1, "cc", "single", "n4", opts(T0)).sessionRef,
		).toBe("sess-user1");
	});
});
