// Structured JSON logs on stdout. Never pass transcripts, tokens or other secrets as fields at
// info level or above; `debug` is off unless LOG_LEVEL=debug.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type Level = keyof typeof LEVELS;

let threshold: number =
	LEVELS[(process.env.LOG_LEVEL as Level) ?? "info"] ?? LEVELS.info;
let silent = process.env.NODE_ENV === "test";

export function setLogLevel(level: Level, quiet = false): void {
	threshold = LEVELS[level];
	silent = quiet;
}

function emit(
	level: Level,
	msg: string,
	fields?: Record<string, unknown>,
): void {
	if (silent || LEVELS[level] < threshold) return;
	const line: Record<string, unknown> = {
		ts: new Date().toISOString(),
		level,
		msg,
	};
	if (fields) {
		for (const [k, v] of Object.entries(fields)) {
			line[k] = v instanceof Error ? v.message : v;
		}
	}
	const text = JSON.stringify(line);
	if (LEVELS[level] >= LEVELS.warn) console.error(text);
	else console.log(text);
}

export const log = {
	debug: (msg: string, fields?: Record<string, unknown>) =>
		emit("debug", msg, fields),
	info: (msg: string, fields?: Record<string, unknown>) =>
		emit("info", msg, fields),
	warn: (msg: string, fields?: Record<string, unknown>) =>
		emit("warn", msg, fields),
	error: (msg: string, fields?: Record<string, unknown>) =>
		emit("error", msg, fields),
};
