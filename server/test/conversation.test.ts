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
		const a = resolveConversation(db, "cc", "new", "note-a", opts(T0));
		recordConversation(db, "cc", a.key, "s-a", T0);
		const b = resolveConversation(db, "cc", "new", "note-b", opts(T0 + 1000));
		expect(a).toEqual({ key: "new:note-a", sessionRef: null });
		expect(b).toEqual({ key: "new:note-b", sessionRef: null });
	});

	test("single: one conversation, its session reused", () => {
		const db = openDb(":memory:");
		const first = resolveConversation(db, "cc", "single", "n1", opts(T0));
		expect(first).toEqual({ key: "single", sessionRef: null });
		recordConversation(db, "cc", first.key, "sess-1", T0);
		const later = resolveConversation(
			db,
			"cc",
			"single",
			"n2",
			opts(T0 + 30 * 86_400_000),
		);
		expect(later).toEqual({ key: "single", sessionRef: "sess-1" });
	});

	test("recent: continue within 15 minutes of the last note, else start over", () => {
		const db = openDb(":memory:");
		const a = resolveConversation(db, "cc", "recent", "n1", opts(T0));
		expect(a).toEqual({ key: "recent:n1", sessionRef: null });
		recordConversation(db, "cc", a.key, "sess-a", T0);

		const b = resolveConversation(
			db,
			"cc",
			"recent",
			"n2",
			opts(T0 + 14 * 60_000),
		);
		expect(b).toEqual({ key: "recent:n1", sessionRef: "sess-a" });
		recordConversation(db, "cc", b.key, "sess-a", T0 + 14 * 60_000);

		// The window counts from the last use, so a chain of notes keeps the conversation.
		const c = resolveConversation(
			db,
			"cc",
			"recent",
			"n3",
			opts(T0 + 28 * 60_000),
		);
		expect(c.sessionRef).toBe("sess-a");

		const d = resolveConversation(
			db,
			"cc",
			"recent",
			"n4",
			opts(T0 + 60 * 60_000),
		);
		expect(d).toEqual({ key: "recent:n4", sessionRef: null });

		// Other targets are separate.
		expect(
			resolveConversation(db, "codex", "recent", "n5", opts(T0)).sessionRef,
		).toBeNull();
	});

	test("daily: one conversation per local calendar day", () => {
		const db = openDb(":memory:");
		// 23:30 UTC on 20 Dec is already 21 Dec in Stockholm.
		const late = Date.parse("2026-12-20T23:30:00Z");
		expect(localDate(new Date(late), "Europe/Stockholm")).toBe("2026-12-21");
		const a = resolveConversation(db, "cc", "daily", "n1", opts(T0));
		expect(a.key).toBe("daily:2026-12-20");
		recordConversation(db, "cc", a.key, "sess-day1", T0);
		expect(
			resolveConversation(db, "cc", "daily", "n2", opts(T0 + 3_600_000))
				.sessionRef,
		).toBe("sess-day1");
		const next = resolveConversation(db, "cc", "daily", "n3", opts(late));
		expect(next).toEqual({ key: "daily:2026-12-21", sessionRef: null });
	});

	test("mode override and reset", () => {
		const db = openDb(":memory:");
		expect(effectiveMode(db, WEBHOOK)).toBe("recent");
		setModeOverride(db, WEBHOOK.id, "daily");
		expect(effectiveMode(db, WEBHOOK)).toBe("daily");
		recordConversation(db, "home", "single", "s", T0);
		expect(resetConversations(db, "home")).toBe(1);
		expect(
			resolveConversation(db, "home", "single", "n", opts(T0)).sessionRef,
		).toBeNull();
	});
});
