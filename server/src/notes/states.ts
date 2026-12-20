export const NOTE_STATUSES = [
	"queued",
	"transcribing",
	"routing",
	"working",
	"needs_approval",
	"done",
	"rejected",
	"failed",
] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

/** Allowed transitions. Anything else is a bug or a race (e.g. a double approve). */
export const TRANSITIONS: Record<NoteStatus, readonly NoteStatus[]> = {
	queued: ["transcribing", "routing", "failed"],
	transcribing: ["routing", "failed"],
	routing: ["working", "needs_approval", "done", "failed"],
	needs_approval: ["working", "rejected"],
	// An agent run whose app tool calls wait for approval ends in needs_approval.
	working: ["done", "needs_approval", "failed"],
	done: [],
	rejected: [],
	// A failed note can be queued again (retry) while its audio or transcript is still there.
	failed: ["queued"],
};

export const TERMINAL: readonly NoteStatus[] = ["done", "rejected", "failed"];

export function canTransition(from: NoteStatus, to: NoteStatus): boolean {
	return TRANSITIONS[from].includes(to);
}

/** States a note may be in to move to `to`. */
export function sourcesOf(to: NoteStatus): NoteStatus[] {
	return NOTE_STATUSES.filter((s) => TRANSITIONS[s].includes(to));
}
