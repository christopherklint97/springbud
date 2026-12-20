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
	userId: number,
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
					"SELECT conv_key FROM conversations WHERE user_id = ? AND target_id = ? AND conv_key LIKE 'recent:%' AND last_used_at >= ? ORDER BY last_used_at DESC LIMIT 1",
				)
				.get(
					userId,
					targetId,
					opts.now - opts.recentWindowMinutes * 60_000,
				) as {
				conv_key: string;
			} | null;
			key = last?.conv_key ?? `recent:${noteId}`;
			break;
		}
	}
	const row = db
		.query(
			"SELECT session_ref FROM conversations WHERE user_id = ? AND target_id = ? AND conv_key = ?",
		)
		.get(userId, targetId, key) as { session_ref: string | null } | null;
	return { key, sessionRef: row?.session_ref ?? null };
}

/** Remembers the session a run used (or created) and marks the conversation as just used. */
export function recordConversation(
	db: Database,
	userId: number,
	targetId: string,
	key: string,
	sessionRef: string | null,
	now = Date.now(),
): void {
	db.query(
		`INSERT INTO conversations (user_id, target_id, conv_key, session_ref, created_at, last_used_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (user_id, target_id, conv_key) DO UPDATE SET
			session_ref = COALESCE(excluded.session_ref, conversations.session_ref),
			last_used_at = excluded.last_used_at`,
	).run(userId, targetId, key, sessionRef, now, now);
}

/** "Start fresh": forget every conversation of a target. The CLI's own files stay. */
export function resetConversations(
	db: Database,
	userId: number,
	targetId: string,
): number {
	return db
		.query("DELETE FROM conversations WHERE user_id = ? AND target_id = ?")
		.run(userId, targetId).changes;
}

export function getUserSetting(
	db: Database,
	userId: number,
	key: string,
): string | null {
	const row = db
		.query("SELECT value FROM user_settings WHERE user_id = ? AND key = ?")
		.get(userId, key) as { value: string } | null;
	return row?.value ?? null;
}

export function setUserSetting(
	db: Database,
	userId: number,
	key: string,
	value: string,
): void {
	db.query(
		"INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value",
	).run(userId, key, value);
}

export function getModeOverride(
	db: Database,
	userId: number,
	targetId: string,
): ConversationMode | null {
	const value = getUserSetting(db, userId, `mode:${targetId}`);
	return value && (CONVERSATION_MODES as readonly string[]).includes(value)
		? (value as ConversationMode)
		: null;
}

export function setModeOverride(
	db: Database,
	userId: number,
	targetId: string,
	mode: ConversationMode,
): void {
	setUserSetting(db, userId, `mode:${targetId}`, mode);
}

export function effectiveMode(
	db: Database,
	userId: number,
	target: TargetConfig,
): ConversationMode {
	return getModeOverride(db, userId, target.id) ?? target.mode;
}

/** Targets are on for every user unless that user turned one off. */
export function targetEnabled(
	db: Database,
	userId: number,
	targetId: string,
): boolean {
	return getUserSetting(db, userId, `enabled:${targetId}`) !== "0";
}

export function setTargetEnabled(
	db: Database,
	userId: number,
	targetId: string,
	enabled: boolean,
): void {
	setUserSetting(db, userId, `enabled:${targetId}`, enabled ? "1" : "0");
}
