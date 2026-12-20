/**
 * Fixed-window counters in memory, keyed by e.g. "pair:<ip>". Good enough for a single-process,
 * single-user server; a restart resets them.
 */
export class RateLimiter {
	private hits = new Map<string, { count: number; resetAt: number }>();

	constructor(
		private readonly limit: number,
		private readonly windowMs: number,
	) {}

	/** True while `key` is under the limit. Does not count. */
	allowed(key: string, now = Date.now()): boolean {
		const h = this.hits.get(key);
		return !h || h.resetAt <= now || h.count < this.limit;
	}

	/** Counts one hit; returns false when the key is now over the limit. */
	hit(key: string, now = Date.now()): boolean {
		let h = this.hits.get(key);
		if (!h || h.resetAt <= now) {
			h = { count: 0, resetAt: now + this.windowMs };
			this.hits.set(key, h);
		}
		h.count++;
		if (this.hits.size > 10_000) this.prune(now);
		return h.count <= this.limit;
	}

	retryAfterSeconds(key: string, now = Date.now()): number {
		const h = this.hits.get(key);
		return h ? Math.max(1, Math.ceil((h.resetAt - now) / 1000)) : 0;
	}

	private prune(now: number): void {
		for (const [k, h] of this.hits) if (h.resetAt <= now) this.hits.delete(k);
	}
}
