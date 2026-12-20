import type { NoteView } from "./store.ts";

type Listener = (note: NoteView) => void;

/** In-process fan-out of note updates to SSE streams. */
export class NoteEvents {
	private listeners = new Set<Listener>();

	subscribe(fn: Listener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	publish(note: NoteView): void {
		for (const fn of this.listeners) {
			try {
				fn(note);
			} catch {
				// a closed stream; its own cleanup unsubscribes it
			}
		}
	}

	get size(): number {
		return this.listeners.size;
	}
}
