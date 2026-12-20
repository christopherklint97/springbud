import type { Database } from "bun:sqlite";
import { type NoteStatus, sourcesOf } from "./states.ts";

export type NoteRow = {
	id: string;
	/** The user the note belongs to. */
	user_id: number;
	device_id: string;
	idempotency_key: string;
	status: NoteStatus;
	created_at: number;
	updated_at: number;
	audio_path: string | null;
	audio_mime: string | null;
	audio_bytes: number | null;
	client_transcript: string | null;
	language: string | null;
	requested_target: string | null;
	transcript: string | null;
	target_id: string | null;
	instruction: string | null;
	risk: string | null;
	approval_reason: string | null;
	conversation_key: string | null;
	session_ref: string | null;
	result: string | null;
	summary: string | null;
	error: string | null;
	finished_at: number | null;
	/** JSON of a NoteAction: app tool calls waiting for (or run after) approval. */
	action: string | null;
};

/** App tool calls that wait for the user's approval and run exactly as stored. */
export type NoteAction = {
	/** "router", or the target whose agent run asked for them. */
	via: string;
	calls: {
		app: string;
		tool: string;
		args: Record<string, unknown>;
		reason: string;
	}[];
};

export function parseAction(raw: string | null): NoteAction | null {
	if (!raw) return null;
	try {
		const a = JSON.parse(raw) as NoteAction;
		return Array.isArray(a?.calls) && a.calls.length ? a : null;
	} catch {
		return null;
	}
}

/** What the API returns: no file paths, no internal session references. */
export type NoteView = {
	id: string;
	status: NoteStatus;
	createdAt: string;
	updatedAt: string;
	finishedAt: string | null;
	language: string | null;
	transcript: string | null;
	target: string | null;
	instruction: string | null;
	risk: string | null;
	approvalReason: string | null;
	summary: string | null;
	result: string | null;
	error: string | null;
	hasAudio: boolean;
	/** App tool calls waiting for approval (exactly what runs when approved). */
	actions:
		| { app: string; tool: string; args: Record<string, unknown> }[]
		| null;
};

export function toView(n: NoteRow): NoteView {
	return {
		id: n.id,
		status: n.status,
		createdAt: new Date(n.created_at).toISOString(),
		updatedAt: new Date(n.updated_at).toISOString(),
		finishedAt: n.finished_at ? new Date(n.finished_at).toISOString() : null,
		language: n.language,
		transcript: n.transcript ?? n.client_transcript,
		target: n.target_id,
		instruction: n.instruction,
		risk: n.risk,
		approvalReason: n.approval_reason,
		summary: n.summary,
		result: n.result,
		error: n.error,
		hasAudio: n.audio_path !== null,
		actions:
			parseAction(n.action)?.calls.map((c) => ({
				app: c.app,
				tool: c.tool,
				args: c.args,
			})) ?? null,
	};
}

export type NewNote = {
	userId: number;
	deviceId: string;
	idempotencyKey: string;
	audioPath: string | null;
	audioMime: string | null;
	audioBytes: number | null;
	clientTranscript: string | null;
	language: string | null;
	requestedTarget: string | null;
};

/** Time-ordered id (UUIDv7), so ids sort by creation. */
export function newNoteId(): string {
	return Bun.randomUUIDv7();
}

/**
 * Inserts a note, or returns the existing one when one of the user's devices already sent the
 * same idempotency key (a retried or relayed upload). `created` tells which. The lookup and the
 * insert run in one transaction in the one server process, so a key makes one note per user.
 */
export function insertNote(
	db: Database,
	n: NewNote,
	now = Date.now(),
): { note: NoteRow; created: boolean } {
	return db.transaction(() => {
		const existing = getByIdempotencyKey(db, n.userId, n.idempotencyKey);
		if (existing) return { note: existing, created: false };
		const id = newNoteId();
		db.query(
			`INSERT INTO notes (id, user_id, device_id, idempotency_key, status, created_at, updated_at,
				audio_path, audio_mime, audio_bytes, client_transcript, language, requested_target)
			VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			n.userId,
			n.deviceId,
			n.idempotencyKey,
			now,
			now,
			n.audioPath,
			n.audioMime,
			n.audioBytes,
			n.clientTranscript,
			n.language,
			n.requestedTarget,
		);
		return { note: getNote(db, id) as NoteRow, created: true };
	})();
}

/**
 * The user's note with this idempotency key, from any of their devices: a watch may upload a
 * recording itself and its phone relay the same one later. Notes from before keys were per user
 * may share a key across devices; the oldest wins.
 */
export function getByIdempotencyKey(
	db: Database,
	userId: number,
	key: string,
): NoteRow | null {
	return db
		.query(
			"SELECT * FROM notes WHERE user_id = ? AND idempotency_key = ? ORDER BY created_at, id LIMIT 1",
		)
		.get(userId, key) as NoteRow | null;
}

/**
 * Any user's note by id: for the pipeline, which works on notes it was handed. Everything that
 * answers a device goes through UserData (users/data.ts), which scopes by user.
 */
export function getNote(db: Database, id: string): NoteRow | null {
	return db.query("SELECT * FROM notes WHERE id = ?").get(id) as NoteRow | null;
}

/** One user's note by id, or null (also when it belongs to someone else). */
export function getUserNote(
	db: Database,
	userId: number,
	id: string,
): NoteRow | null {
	return db
		.query("SELECT * FROM notes WHERE id = ? AND user_id = ?")
		.get(id, userId) as NoteRow | null;
}

/** One user's notes changed after `since` (ms), newest first. */
export function listNotes(
	db: Database,
	userId: number,
	since: number,
	limit: number,
): NoteRow[] {
	return db
		.query(
			"SELECT * FROM notes WHERE user_id = ? AND updated_at > ? ORDER BY created_at DESC LIMIT ?",
		)
		.all(userId, since, limit) as NoteRow[];
}

type Patch = Partial<
	Pick<
		NoteRow,
		| "transcript"
		| "language"
		| "target_id"
		| "instruction"
		| "risk"
		| "approval_reason"
		| "conversation_key"
		| "session_ref"
		| "result"
		| "summary"
		| "error"
		| "finished_at"
		| "audio_path"
		| "action"
	>
>;

export class TransitionError extends Error {
	constructor(
		readonly id: string,
		readonly to: NoteStatus,
		readonly actual: NoteStatus | null,
	) {
		super(`note ${id}: cannot move ${actual ?? "(missing)"} → ${to}`);
	}
}

/**
 * Moves a note to `to` atomically, only from a state that allows it (compare-and-set), and
 * applies `patch` in the same statement. Throws TransitionError otherwise, so two workers or a
 * double "approve" can never both win.
 */
export function transition(
	db: Database,
	id: string,
	to: NoteStatus,
	patch: Patch = {},
	now = Date.now(),
	/** Narrow the allowed source states (e.g. approve only from needs_approval). */
	only?: NoteStatus[],
): NoteRow {
	const from = only
		? sourcesOf(to).filter((s) => only.includes(s))
		: sourcesOf(to);
	const cols = Object.keys(patch) as (keyof Patch)[];
	const sets = ["status = ?", "updated_at = ?", ...cols.map((c) => `${c} = ?`)];
	const values = [to, now, ...cols.map((c) => patch[c] ?? null)];
	const res = db
		.query(
			`UPDATE notes SET ${sets.join(", ")} WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})`,
		)
		.run(...(values as (string | number | null)[]), id, ...from);
	if (res.changes !== 1) {
		const actual = getNote(db, id)?.status ?? null;
		throw new TransitionError(id, to, actual);
	}
	return getNote(db, id) as NoteRow;
}

/** Updates fields without changing status (e.g. clearing audio_path). */
export function patchNote(db: Database, id: string, patch: Patch): void {
	const cols = Object.keys(patch) as (keyof Patch)[];
	if (cols.length === 0) return;
	db.query(
		`UPDATE notes SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
	).run(
		...(cols.map((c) => patch[c] ?? null) as (string | number | null)[]),
		id,
	);
}

export function notesInStatus(db: Database, statuses: NoteStatus[]): NoteRow[] {
	return db
		.query(
			`SELECT * FROM notes WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at`,
		)
		.all(...statuses) as NoteRow[];
}
