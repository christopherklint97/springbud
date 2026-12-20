import type { NoteView } from "./store.ts";

type Listener = (note: NoteView) => void;

/**
 * In-process fan-out of note updates to SSE streams. Listeners subscribe for one user and only
 * ever get that user's notes.
 */
export class NoteEvents {
	private listeners = new Map<number, Set<Listener>>();

	subscribe(userId: number, fn: Listener): () => void {
		let set = this.listeners.get(userId);
		if (!set) {
			set = new Set();
			this.listeners.set(userId, set);
		}
		set.add(fn);
		return () => {
			set.delete(fn);
			if (!set.size) this.listeners.delete(userId);
		};
	}

	publish(userId: number, note: NoteView): void {
		for (const fn of this.listeners.get(userId) ?? []) {
			try {
				fn(note);
			} catch {
				// a closed stream; its own cleanup unsubscribes it
			}
		}
	}

	get size(): number {
		let n = 0;
		for (const set of this.listeners.values()) n += set.size;
		return n;
	}
}
