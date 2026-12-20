import type { Database } from "bun:sqlite";
import {
	CONVERSATION_MODES,
	type ConversationMode,
	type TargetConfig,
} from "../config.ts";

export type Conversation = {
	/** Stable key for this conversation within the target, e.g. "single" or "daily:2026-12-20". */
	key: string;
	/** The target's own session/thread id from an earlier run, or null to start a new one. */
	sessionRef: string | null;
};

/** YYYY-MM-DD in the given time zone. */
export function localDate(now: Date, timeZone: string): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);
}

/**
 * Maps a target's conversation mode to a conversation for this note:
 * - new: a fresh conversation every note
 * - single: one conversation forever (until reset)
 * - recent: continue the last conversation if it was used within the window, else a new one
 * - daily: one conversation per local calendar day
 */
export function resolveConversation(
	db: Database,
	targetId: string,
	mode: ConversationMode,
	noteId: string,
	opts: { now: number; timeZone: string; recentWindowMinutes: number },
): Conversation {
	let key: string;
	switch (mode) {
		case "new":
			return { key: `new:${noteId}`, sessionRef: null };
		case "single":
			key = "single";
			break;
		case "daily":
			key = `daily:${localDate(new Date(opts.now), opts.timeZone)}`;
			break;
		case "recent": {
			const last = db
				.query(
					"SELECT conv_key FROM conversations WHERE target_id = ? AND conv_key LIKE 'recent:%' AND last_used_at >= ? ORDER BY last_used_at DESC LIMIT 1",
				)
				.get(targetId, opts.now - opts.recentWindowMinutes * 60_000) as {
				conv_key: string;
			} | null;
			key = last?.conv_key ?? `recent:${noteId}`;
			break;
		}
	}
	const row = db
		.query(
			"SELECT session_ref FROM conversations WHERE target_id = ? AND conv_key = ?",
		)
		.get(targetId, key) as { session_ref: string | null } | null;
	return { key, sessionRef: row?.session_ref ?? null };
}

/** Remembers the session a run used (or created) and marks the conversation as just used. */
export function recordConversation(
	db: Database,
	targetId: string,
	key: string,
	sessionRef: string | null,
	now = Date.now(),
): void {
	db.query(
		`INSERT INTO conversations (target_id, conv_key, session_ref, created_at, last_used_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (target_id, conv_key) DO UPDATE SET
			session_ref = COALESCE(excluded.session_ref, conversations.session_ref),
			last_used_at = excluded.last_used_at`,
	).run(targetId, key, sessionRef, now, now);
}

/** "Start fresh": forget every conversation of a target. The CLI's own files stay. */
export function resetConversations(db: Database, targetId: string): number {
	return db.query("DELETE FROM conversations WHERE target_id = ?").run(targetId)
		.changes;
}

export function getModeOverride(
	db: Database,
	targetId: string,
): ConversationMode | null {
	const row = db
		.query("SELECT value FROM settings WHERE key = ?")
		.get(`mode:${targetId}`) as {
		value: string;
	} | null;
	return row && (CONVERSATION_MODES as readonly string[]).includes(row.value)
		? (row.value as ConversationMode)
		: null;
}

export function setModeOverride(
	db: Database,
	targetId: string,
	mode: ConversationMode,
): void {
	db.query(
		"INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
	).run(`mode:${targetId}`, mode);
}

export function effectiveMode(
	db: Database,
	target: TargetConfig,
): ConversationMode {
	return getModeOverride(db, target.id) ?? target.mode;
}
