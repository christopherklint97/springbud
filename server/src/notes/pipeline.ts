import type { Database } from "bun:sqlite";
import type { SecretBox } from "../apps/crypto.ts";
import { AppError, type AppGateway, type UserApps } from "../apps/gateway.ts";
import { resultText } from "../apps/mcp-client.ts";
import type { Env, TargetConfig } from "../config.ts";
import { log } from "../log.ts";
import type { Notifier } from "../notify/index.ts";
import type { ModelClient } from "../router/openrouter.ts";
import {
	type Decision,
	type RouterApps,
	route,
	summarize,
	type ToolStep,
} from "../router/router.ts";
import {
	base64Bytes,
	transcribe,
	transcriptionCostUsd,
} from "../stt/transcribe.ts";
import {
	effectiveMode,
	recordConversation,
	resolveConversation,
} from "../targets/conversation.ts";
import { effectiveMcpConfig } from "../targets/mcp.ts";
import {
	type AgentAccount,
	RunSlots,
	type TargetRunner,
} from "../targets/runner.ts";
import { addCost, today, UserData } from "../users/data.ts";
import { getUser, type User } from "../users/store.ts";
import { deleteAudio, sniffAudio } from "./audio.ts";
import type { NoteEvents } from "./events.ts";
import type { NoteStatus } from "./states.ts";
import {
	getNote,
	type NoteAction,
	type NoteRow,
	notesInStatus,
	parseAction,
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
	/** Connected apps (absent when SECRETS_KEY is not set). */
	apps?: AppGateway;
	/** SECRETS_KEY: opens each user's own MCP servers for Claude Code targets. */
	box?: SecretBox | null;
	/** A user's agent account (Unix account, home, workspace). */
	account: (userId: number) => AgentAccount;
	/** CLI runs at once across users (default 2); each user runs one at a time. */
	maxConcurrentRuns?: number;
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
 * a time per user, and at most MAX_CONCURRENT_RUNS CLI runs at once (`slots`), since the CLIs
 * are heavy. Every step works with the note owner's data only: their targets, conversations,
 * connected apps and agent account.
 */
export class Pipeline {
	private readonly queue: string[] = [];
	private active = 0;
	private readonly inflight = new Set<Promise<unknown>>();
	readonly slots: RunSlots;
	private readonly now: () => number;
	private stopped = false;

	constructor(private readonly d: PipelineDeps) {
		this.now = d.now ?? Date.now;
		this.slots = new RunSlots(d.maxConcurrentRuns ?? d.env.MAX_CONCURRENT_RUNS);
	}

	private owner(note: NoteRow): User {
		const user = getUser(this.d.db, note.user_id);
		if (!user) throw new Error("The note's user is gone.");
		if (user.disabled_at !== null) throw new Error("The user is disabled.");
		return user;
	}

	/**
	 * The model client for one user's note: adds each call's cost to their day. Chat calls
	 * (routing, summaries and the audio model's transcription) report it; the plain transcription
	 * fallback is estimated when it does not (transcriptionCostUsd).
	 */
	private clientFor(userId: number): ModelClient {
		const { client, db, env } = this.d;
		const count = (usd: number | undefined) => {
			if (usd) addCost(db, userId, today(env, this.now()), usd);
		};
		return {
			chat: async (opts) => {
				const res = await client.chat(opts);
				count(res.costUsd);
				return res;
			},
			transcribe: async (opts) => {
				const res = await client.transcribe(opts);
				count(transcriptionCostUsd(env, res, base64Bytes(opts.audioBase64)));
				return res;
			},
		};
	}

	private appsFor(userId: number): UserApps | undefined {
		return this.d.apps?.enabled ? this.d.apps.forUser(userId) : undefined;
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
		this.d.events.publish(note.user_id, view);
		const user = getUser(this.d.db, note.user_id);
		if (user) void this.d.notifier.notify(view, user);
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
		const { db, env } = this.d;
		let note = getNote(db, id);
		if (note?.status !== "queued") return;
		const started = this.now();
		try {
			const user = this.owner(note);
			const data = new UserData(db, user);
			const client = this.clientFor(user.id);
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
			const targets = data.enabledTargets(this.d.targets);
			const decision = await route(client, env, {
				transcript,
				language: note.language,
				targets,
				requestedTarget: targets.some((t) => t.id === note?.requested_target)
					? note.requested_target
					: null,
				apps: this.routerApps(
					user.id,
					targets.map((t) => t.id),
				),
			});
			log.info("routed", {
				note: id,
				kind: decision.kind,
				target: decision.kind === "handoff" ? decision.targetId : "router",
				approval:
					decision.kind === "handoff"
						? decision.needsApproval
						: decision.kind === "tool_approval",
				tools: decision.kind === "handoff" ? 0 : decision.steps.length,
				ms: this.now() - started,
			});
			await this.apply(note, decision);
		} catch (err) {
			this.fail(id, err);
		}
	}

	private routerApps(
		userId: number,
		targetIds: string[],
	): RouterApps | undefined {
		const apps = this.appsFor(userId);
		if (!apps) return undefined;
		const tools = apps.routerTools();
		if (!tools.length) return undefined;
		return {
			tools,
			summary: apps.summary(targetIds),
			call: (app, tool, args) => apps.call(app, tool, args),
			approvalReason: (app, tool, args, transcript) =>
				apps.approvalReason(app, tool, args, transcript),
			resultText: (r) => resultText(r),
		};
	}

	private async apply(note: NoteRow, decision: Decision): Promise<void> {
		if (decision.kind === "reply") {
			this.finish(
				note.id,
				"router",
				withSteps(decision.text, decision.steps),
				decision.text,
				null,
				null,
			);
			return;
		}
		if (decision.kind === "tool_approval") {
			const action: NoteAction = { via: "router", calls: [decision.call] };
			this.move(note.id, "needs_approval", {
				target_id: "router",
				instruction: decision.instruction,
				risk: decision.risk,
				approval_reason: decision.call.reason,
				action: JSON.stringify(action),
				result: decision.steps.length ? withSteps("", decision.steps) : null,
			});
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

	/**
	 * Approves a note waiting in needs_approval; the hand-off or the app calls run in the
	 * background.
	 */
	approve(id: string): NoteRow {
		// Only from needs_approval, and with the target, instruction and app calls of the row the
		// update returned: what was approved is exactly what runs.
		const moved = this.move(id, "working", {}, ["needs_approval"]);
		const action = parseAction(moved.action);
		this.track(
			(action
				? this.runApprovedCalls(moved, action)
				: this.runHandoff(moved, moved.target_id ?? "", moved.instruction ?? "")
			).catch((err) => this.fail(id, err)),
		);
		return moved;
	}

	/** Runs the app calls the user approved, exactly as stored, then summarises. */
	private async runApprovedCalls(
		note: NoteRow,
		action: NoteAction,
	): Promise<void> {
		this.owner(note);
		// The note owner's apps, whoever approved it.
		const apps = this.appsFor(note.user_id);
		if (!apps) throw new Error("Connected apps are not configured.");
		const steps: ToolStep[] = [];
		for (const c of action.calls) {
			try {
				const r = await apps.call(c.app, c.tool, c.args);
				steps.push({ ...c, ok: !r.isError, output: resultText(r) });
			} catch (err) {
				steps.push({
					...c,
					ok: false,
					output:
						err instanceof AppError ? err.message : "The app call failed.",
				});
			}
		}
		log.info("approved app calls ran", {
			note: note.id,
			calls: steps.length,
			failed: steps.filter((s) => !s.ok).length,
		});
		const previous = note.result ? `${note.result}\n\n` : "";
		const result = previous + withSteps("", steps);
		const transcript = note.transcript ?? note.client_transcript ?? "";
		const summary = await summarize(
			this.clientFor(note.user_id),
			this.d.env,
			result,
			transcript,
		);
		this.finish(
			note.id,
			note.target_id ?? "router",
			result.slice(0, MAX_RESULT_CHARS),
			summary,
			note.conversation_key,
			note.session_ref,
		);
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
		const { db, env } = this.d;
		const user = this.owner(note);
		const client = this.clientFor(user.id);
		const target = this.d.targets.find((t) => t.id === targetId);
		if (!target)
			throw new Error(`Target "${targetId}" is no longer configured.`);
		if (!new UserData(db, user).targetEnabled(target.id))
			throw new Error(`Target "${targetId}" is turned off.`);
		const runner = this.d.runnerFor(target);
		const transcript = note.transcript ?? note.client_transcript ?? "";
		const usesCli = target.kind !== "webhook";
		await this.slots.run(user.id, usesCli, async () => {
			const started = this.now();
			const mode = effectiveMode(db, user.id, target);
			const conversation = resolveConversation(
				db,
				user.id,
				target.id,
				mode,
				note.id,
				{
					now: started,
					timeZone: env.TIMEZONE,
					recentWindowMinutes: env.RECENT_WINDOW_MINUTES,
				},
			);
			// Agent targets reach the note owner's connected apps through the local proxy, with a
			// token for this run only.
			const run =
				target.kind !== "webhook"
					? (this.appsFor(user.id)?.openRun({
							noteId: note.id,
							targetId: target.id,
							transcript,
							timeoutMs:
								(target.timeoutSeconds ?? 0) * 1000 ||
								env.AGENT_TIMEOUT_SECONDS * 1000,
						}) ?? null)
					: null;
			let out: Awaited<ReturnType<typeof runner.run>>;
			let blocked: NoteAction["calls"] = [];
			try {
				// The note owner's own MCP servers on top of the target's default: only theirs.
				const mcpConfig =
					target.kind === "claude_code"
						? effectiveMcpConfig(db, this.d.box ?? null, user.id, target)
						: null;
				out = await runner.run({
					noteId: note.id,
					createdAt: new Date(note.created_at).toISOString(),
					transcript,
					instruction,
					language: note.language,
					mode,
					conversation,
					user: {
						id: user.id,
						name: user.name,
						account: this.d.account(user.id),
					},
					apps: run ? { url: run.url, token: run.token } : null,
					mcpConfig,
				});
			} finally {
				blocked = run?.close() ?? [];
			}
			recordConversation(
				db,
				user.id,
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
			if (blocked.length) {
				// The agent asked for app actions that need the user's approval: the note waits,
				// and approving runs exactly those calls.
				const action: NoteAction = { via: target.id, calls: blocked };
				this.move(note.id, "needs_approval", {
					target_id: target.id,
					result: out.output.slice(0, MAX_RESULT_CHARS),
					summary,
					conversation_key: conversation.key,
					session_ref: out.sessionRef,
					approval_reason: blocked.map((b) => b.reason).join(" "),
					action: JSON.stringify(action),
				});
				return;
			}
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

/** A result with the app calls the router made, as plain lines before the reply. */
function withSteps(text: string, steps: ToolStep[]): string {
	if (!steps.length) return text;
	const lines = steps.map(
		(s) =>
			`${s.ok ? "✓" : "✗"} ${s.app} · ${s.tool}${s.output ? `\n${s.output}` : ""}`,
	);
	return [...lines, text].filter(Boolean).join("\n\n");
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
