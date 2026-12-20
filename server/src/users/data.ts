// The one place where a user's own data is read and written for a request: every query here is
// scoped by the user's id. The HTTP layer only reaches notes, devices, conversations, settings
// and usage through a UserData; connected apps through AppGateway.forUser.
import type { Database } from "bun:sqlite";
import type { SecretBox } from "../apps/crypto.ts";
import {
	createDevice,
	type Device,
	listDevices,
	type PushToken,
	revokeDevice,
	setPushToken,
} from "../auth/tokens.ts";
import type { ConversationMode, Env, TargetConfig } from "../config.ts";
import {
	getByIdempotencyKey,
	getUserNote,
	insertNote,
	listNotes,
	type NewNote,
	type NoteRow,
} from "../notes/store.ts";
import {
	effectiveMode,
	localDate,
	resetConversations,
	setModeOverride,
	setTargetEnabled,
	targetEnabled,
} from "../targets/conversation.ts";
import {
	clearMcpOverride,
	getMcpOverride,
	type McpOverride,
	setMcpOverride,
} from "../targets/mcp.ts";
import type { User } from "./store.ts";

export type Usage = { day: string; notes: number; costUsd: number };
export type Limits = { notes: number; spendUsd: number };

export class UserData {
	constructor(
		private readonly db: Database,
		readonly user: User,
	) {}

	get id(): number {
		return this.user.id;
	}

	// --- notes ----------------------------------------------------------------------------

	insertNote(
		n: Omit<NewNote, "userId">,
		now = Date.now(),
	): { note: NoteRow; created: boolean } {
		return insertNote(this.db, { ...n, userId: this.id }, now);
	}

	note(id: string): NoteRow | null {
		return getUserNote(this.db, this.id, id);
	}

	noteByIdempotencyKey(key: string): NoteRow | null {
		return getByIdempotencyKey(this.db, this.id, key);
	}

	notes(since: number, limit: number): NoteRow[] {
		return listNotes(this.db, this.id, since, limit);
	}

	// --- devices --------------------------------------------------------------------------

	devices(): Device[] {
		return listDevices(this.db, this.id);
	}

	revokeDevice(idOrPrefix: string, now = Date.now()): Device | null {
		return revokeDevice(this.db, idOrPrefix, this.id, now);
	}

	/** A new device of this user, e.g. a watch paired through its phone. */
	addDevice(name: string, now = Date.now()): { token: string; device: Device } {
		return createDevice(this.db, this.id, name, now);
	}

	setPushToken(
		deviceId: string,
		push: PushToken | null,
		now = Date.now(),
	): boolean {
		return setPushToken(this.db, this.id, deviceId, push, now);
	}

	// --- targets --------------------------------------------------------------------------

	mode(target: TargetConfig): ConversationMode {
		return effectiveMode(this.db, this.id, target);
	}

	setMode(targetId: string, mode: ConversationMode): void {
		setModeOverride(this.db, this.id, targetId, mode);
	}

	resetConversations(targetId: string): number {
		return resetConversations(this.db, this.id, targetId);
	}

	targetEnabled(targetId: string): boolean {
		return targetEnabled(this.db, this.id, targetId);
	}

	setTargetEnabled(targetId: string, enabled: boolean): void {
		setTargetEnabled(this.db, this.id, targetId, enabled);
	}

	/** The user's own MCP servers for a Claude Code target (sealed with SECRETS_KEY). */
	mcpOverride(box: SecretBox | null, targetId: string): McpOverride | null {
		return getMcpOverride(this.db, box, this.id, targetId);
	}

	setMcpOverride(
		box: SecretBox | null,
		targetId: string,
		config: McpOverride,
		now = Date.now(),
	): void {
		setMcpOverride(this.db, box, this.id, targetId, config, now);
	}

	clearMcpOverride(targetId: string): boolean {
		return clearMcpOverride(this.db, this.id, targetId);
	}

	/** The installation's targets this user has on. */
	enabledTargets(targets: TargetConfig[]): TargetConfig[] {
		return targets.filter((t) => this.targetEnabled(t.id));
	}

	// --- usage and caps -------------------------------------------------------------------

	usage(day: string): Usage {
		return usageOn(this.db, this.id, day);
	}
}

export function usageOn(db: Database, userId: number, day: string): Usage {
	const row = db
		.query(
			"SELECT notes, cost_usd FROM usage_daily WHERE user_id = ? AND day = ?",
		)
		.get(userId, day) as { notes: number; cost_usd: number } | null;
	return { day, notes: row?.notes ?? 0, costUsd: row?.cost_usd ?? 0 };
}

export function countNote(db: Database, userId: number, day: string): void {
	db.query(
		`INSERT INTO usage_daily (user_id, day, notes) VALUES (?, ?, 1)
		ON CONFLICT (user_id, day) DO UPDATE SET notes = notes + 1`,
	).run(userId, day);
}

/** Adds an OpenRouter cost (USD, as reported with the response) to the user's day. */
export function addCost(
	db: Database,
	userId: number,
	day: string,
	usd: number,
): void {
	if (!(usd > 0) || !Number.isFinite(usd)) return;
	db.query(
		`INSERT INTO usage_daily (user_id, day, cost_usd) VALUES (?, ?, ?)
		ON CONFLICT (user_id, day) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd`,
	).run(userId, day, usd);
}

export function today(env: Env, now = Date.now()): string {
	return localDate(new Date(now), env.TIMEZONE);
}

/** The user's caps: their own override, else the installation default. 0 means no cap. */
export function limitsFor(user: User, env: Env): Limits {
	return {
		notes: user.daily_note_limit ?? env.DAILY_NOTE_LIMIT,
		spendUsd: user.daily_spend_limit_usd ?? env.DAILY_SPEND_LIMIT_USD,
	};
}

/** Why the user may not send another note today, or null. */
export function overQuota(
	db: Database,
	user: User,
	env: Env,
	now = Date.now(),
): "notes" | "spend" | null {
	const limits = limitsFor(user, env);
	const used = usageOn(db, user.id, today(env, now));
	if (limits.notes > 0 && used.notes >= limits.notes) return "notes";
	if (limits.spendUsd > 0 && used.costUsd >= limits.spendUsd) return "spend";
	return null;
}
