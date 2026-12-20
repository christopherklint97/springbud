import type { Database } from "bun:sqlite";
import type { Env, TargetConfig } from "../config.ts";
import { log } from "../log.ts";
import type { Notifier } from "../notify/index.ts";
import type { ModelClient } from "../router/openrouter.ts";
import { type Decision, route, summarize } from "../router/router.ts";
import { transcribe } from "../stt/transcribe.ts";
import {
	effectiveMode,
	recordConversation,
	resolveConversation,
} from "../targets/conversation.ts";
import { Mutex, type TargetRunner } from "../targets/runner.ts";
import { deleteAudio, sniffAudio } from "./audio.ts";
import type { NoteEvents } from "./events.ts";
import type { NoteStatus } from "./states.ts";
import {
	getNote,
	type NoteRow,
	notesInStatus,
	patchNote,
	TransitionError,
	toView,
	transition,
} from "./store.ts";

export type PipelineDeps = {
	db: Database;
	env: Env;
	targets: TargetConfig[];
	client: ModelClient;
	runnerFor: (t: TargetConfig) => TargetRunner;
	events: NoteEvents;
	notifier: Notifier;
	now?: () => number;
};

const PREPARE_CONCURRENCY = 2;
const MAX_RESULT_CHARS = 20_000;

/** Short and free of file paths, for the note's error field. */
function publicError(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	return msg
		.replace(/\/[\w./-]+/g, "…")
		.replace(/\s+/g, " ")
		.slice(0, 300);
}

/**
 * The note queue: queued → transcribing → routing → (working | needs_approval | done) → done,
 * or failed. Transcription and routing run up to two notes at a time; agent hand-offs run one at
 * a time (`agentLock`), since the CLIs are heavy and share the user's plan limits.
 */
export class Pipeline {
	private readonly queue: string[] = [];
	private active = 0;
	private readonly inflight = new Set<Promise<unknown>>();
	private readonly agentLock = new Mutex();
	private readonly now: () => number;
	private stopped = false;

	constructor(private readonly d: PipelineDeps) {
		this.now = d.now ?? Date.now;
	}

	/** Restart recovery, then work through what is queued. */
	start(): void {
		const { db } = this.d;
		const t = this.now();
		// Interrupted before any agent ran: safe to redo.
		db.query(
			"UPDATE notes SET status = 'queued', updated_at = ? WHERE status IN ('transcribing', 'routing')",
		).run(t);
		// Interrupted during a hand-off: the agent may already have acted, so never redo it
		// silently. The user can retry.
		for (const n of notesInStatus(db, ["working"])) {
			this.fail(
				n.id,
				"Interrupted by a server restart; not retried automatically.",
			);
		}
		for (const n of notesInStatus(db, ["queued"])) this.enqueue(n.id);
	}

	stop(): void {
		this.stopped = true;
	}

	enqueue(id: string): void {
		if (this.stopped || this.queue.includes(id)) return;
		this.queue.push(id);
		this.pump();
	}

	/** Resolves when nothing is queued or running (tests and shutdown). */
	async idle(): Promise<void> {
		while (this.inflight.size || this.queue.length) {
			await Promise.allSettled([...this.inflight]);
		}
	}

	private track<T>(p: Promise<T>): Promise<T> {
		this.inflight.add(p);
		p.finally(() => this.inflight.delete(p)).catch(() => {});
		return p;
	}

	private pump(): void {
		while (this.active < PREPARE_CONCURRENCY && this.queue.length) {
			const id = this.queue.shift() as string;
			this.active++;
			this.track(
				this.process(id).finally(() => {
					this.active--;
					this.pump();
				}),
			);
		}
	}

	private publish(note: NoteRow): void {
		const view = toView(note);
		this.d.events.publish(view);
		void this.d.notifier.notify(view);
	}

	private move(
		id: string,
		to: NoteStatus,
		patch: Parameters<typeof transition>[3] = {},
		only?: NoteStatus[],
	): NoteRow {
		const note = transition(this.d.db, id, to, patch, this.now(), only);
		this.publish(note);
		return note;
	}

	private fail(id: string, err: unknown): void {
		if (err instanceof TransitionError) {
			log.warn("note changed underneath", {
				note: id,
				to: err.to,
				actual: err.actual,
			});
			return;
		}
		const error = publicError(err);
		// The message can quote agent or provider output: it is stored on the note, but only its
		// prefix (e.g. "codex failed (exit 1)") goes to the log.
		log.warn("note failed", {
			note: id,
			kind: error.split(":")[0]?.slice(0, 60),
		});
		try {
			this.move(id, "failed", { error, finished_at: this.now() });
		} catch (e) {
			log.error("could not mark note failed", {
				note: id,
				error: (e as Error).message,
			});
		}
	}

	private async process(id: string): Promise<void> {
		const { db, env, client } = this.d;
		let note = getNote(db, id);
		if (note?.status !== "queued") return;
		const started = this.now();
		try {
			let transcript = note.client_transcript?.trim() ?? "";
			if (!transcript && note.transcript) transcript = note.transcript; // a retry
			if (!transcript) {
				if (!note.audio_path)
					throw new Error("The note has neither audio nor a transcript.");
				note = this.move(id, "transcribing");
				const bytes = await Bun.file(note.audio_path as string).bytes();
				const kind = sniffAudio(bytes);
				if (!kind) throw new Error("Unsupported audio format.");
				transcript = await transcribe(
					client,
					env,
					bytes,
					kind.format,
					note.language,
				);
				if (!transcript)
					throw new Error("No speech was recognised in the recording.");
			}
			note = this.move(id, "routing", { transcript });
			const decision = await route(client, env, {
				transcript,
				language: note.language,
				targets: this.d.targets,
				requestedTarget: note.requested_target,
			});
			log.info("routed", {
				note: id,
				kind: decision.kind,
				target: decision.kind === "handoff" ? decision.targetId : "router",
				approval: decision.kind === "handoff" ? decision.needsApproval : false,
				ms: this.now() - started,
			});
			await this.apply(note, decision);
		} catch (err) {
			this.fail(id, err);
		}
	}

	private async apply(note: NoteRow, decision: Decision): Promise<void> {
		if (decision.kind === "reply") {
			this.finish(note.id, "router", decision.text, decision.text, null, null);
			return;
		}
		if (decision.needsApproval) {
			this.move(note.id, "needs_approval", {
				target_id: decision.targetId,
				instruction: decision.instruction,
				risk: decision.risk,
				approval_reason: decision.approvalReason,
			});
			return;
		}
		await this.handoff(
			note.id,
			decision.targetId,
			decision.instruction,
			decision.risk,
		);
	}

	/** Approves a note waiting in needs_approval; the hand-off runs in the background. */
	approve(id: string): NoteRow {
		// Only from needs_approval, and with the target and instruction of the row the update
		// returned: what was approved is exactly what runs.
		const moved = this.move(id, "working", {}, ["needs_approval"]);
		this.track(
			this.runHandoff(
				moved,
				moved.target_id ?? "",
				moved.instruction ?? "",
			).catch((err) => this.fail(id, err)),
		);
		return moved;
	}

	reject(id: string): NoteRow {
		const note = this.move(id, "rejected", {
			summary: "Rejected",
			finished_at: this.now(),
		});
		return note;
	}

	/** A failed note goes back to the queue (needs its audio or transcript). */
	retry(id: string): NoteRow {
		const note = getNote(this.d.db, id);
		if (
			note &&
			!note.audio_path &&
			!note.transcript &&
			!note.client_transcript
		) {
			throw new Error(
				"Nothing left to retry: the audio was deleted and there is no transcript.",
			);
		}
		// Routed afresh: nothing from the previous decision carries over.
		const moved = this.move(id, "queued", {
			error: null,
			finished_at: null,
			target_id: null,
			instruction: null,
			risk: null,
			approval_reason: null,
			result: null,
			summary: null,
		});
		this.enqueue(id);
		return moved;
	}

	private async handoff(
		id: string,
		targetId: string,
		instruction: string,
		risk: string,
	) {
		const note = this.move(id, "working", {
			target_id: targetId,
			instruction,
			risk,
		});
		await this.runHandoff(note, targetId, instruction);
	}

	private async runHandoff(
		note: NoteRow,
		targetId: string,
		instruction: string,
	): Promise<void> {
		const { db, env, client } = this.d;
		const target = this.d.targets.find((t) => t.id === targetId);
		if (!target)
			throw new Error(`Target "${targetId}" is no longer configured.`);
		const runner = this.d.runnerFor(target);
		const transcript = note.transcript ?? note.client_transcript ?? "";
		await this.agentLock.run(async () => {
			const started = this.now();
			const mode = effectiveMode(db, target);
			const conversation = resolveConversation(db, target.id, mode, note.id, {
				now: started,
				timeZone: env.TIMEZONE,
				recentWindowMinutes: env.RECENT_WINDOW_MINUTES,
			});
			const out = await runner.run({
				noteId: note.id,
				createdAt: new Date(note.created_at).toISOString(),
				transcript,
				instruction,
				language: note.language,
				mode,
				conversation,
			});
			recordConversation(
				db,
				target.id,
				conversation.key,
				out.sessionRef,
				this.now(),
			);
			log.info("hand-off done", {
				note: note.id,
				target: target.id,
				mode,
				resumed: conversation.sessionRef !== null,
				ms: this.now() - started,
			});
			const summary = await summarize(client, env, out.output, transcript);
			this.finish(
				note.id,
				target.id,
				out.output.slice(0, MAX_RESULT_CHARS),
				summary,
				conversation.key,
				out.sessionRef,
			);
		});
	}

	private finish(
		id: string,
		targetId: string,
		result: string,
		summary: string,
		conversationKey: string | null,
		sessionRef: string | null,
	): void {
		const note = this.move(id, "done", {
			target_id: targetId,
			result,
			summary,
			conversation_key: conversationKey,
			session_ref: sessionRef,
			finished_at: this.now(),
		});
		if (this.d.env.AUDIO_RETENTION_DAYS === 0 && note.audio_path) {
			deleteAudio(note.audio_path);
			patchNote(this.d.db, id, { audio_path: null });
		}
	}
}

/** Deletes audio past its retention: done notes after N days, failed/rejected after M days. */
export function sweepAudio(db: Database, env: Env, now = Date.now()): number {
	const day = 86_400_000;
	const rows = db
		.query(
			`SELECT id, audio_path FROM notes WHERE audio_path IS NOT NULL AND (
				(status = 'done' AND updated_at < ?) OR
				(status IN ('failed', 'rejected') AND updated_at < ?))`,
		)
		.all(
			now - env.AUDIO_RETENTION_DAYS * day,
			now - env.FAILED_AUDIO_RETENTION_DAYS * day,
		) as {
		id: string;
		audio_path: string;
	}[];
	for (const r of rows) {
		deleteAudio(r.audio_path);
		patchNote(db, r.id, { audio_path: null });
	}
	return rows.length;
}
