// The server for the end-to-end test: the real Springbud server (built web recorder, real
// pipeline) with NODE_ENV=test, so sign-in codes go to an outbox file and never to Resend, and
// OPENROUTER_BASE_URL pointing at a stub here, so nothing reaches OpenRouter. Also writes what
// the test needs into e2e/.run: an owner pairing code and a WAV "voice" for Chromium's fake
// microphone. Run by playwright.config.ts (webServer).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const RUN_DIR = join(import.meta.dir, ".run");
export const PORT = 3397;
const STUB_PORT = 3398;

rmSync(RUN_DIR, { recursive: true, force: true });
mkdirSync(RUN_DIR, { recursive: true });
writeFileSync(join(RUN_DIR, "targets.yaml"), "targets: []\n");
writeFileSync(join(RUN_DIR, "speech.wav"), speechWav());

/**
 * A second of silence, then 1.6 s of voice-like syllables (harmonic bursts with a moving pitch,
 * so noise suppression keeps them), then 4 s of silence: the recorder hears speech and stops by
 * itself. Chromium loops the file.
 */
function speechWav(): Uint8Array {
	const rate = 16_000;
	const samples = new Int16Array(rate * 6.6);
	const start = rate;
	for (let i = 0; i < rate * 1.6; i++) {
		const tSec = i / rate;
		const syllable = tSec % 0.2;
		if (syllable > 0.15) continue;
		const env = Math.sin((Math.PI * syllable) / 0.15);
		const f0 = 140 + 60 * Math.sin(2 * Math.PI * 1.3 * tSec);
		let v = 0;
		for (let k = 1; k <= 6; k++) v += Math.sin(2 * Math.PI * f0 * k * tSec) / k;
		samples[start + i] = Math.round(0.45 * env * v * 32767 * 0.6);
	}
	const data = new Uint8Array(samples.buffer);
	const out = new Uint8Array(44 + data.length);
	const dv = new DataView(out.buffer);
	const str = (o: number, s: string) => {
		for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i);
	};
	str(0, "RIFF");
	dv.setUint32(4, 36 + data.length, true);
	str(8, "WAVE");
	str(12, "fmt ");
	dv.setUint32(16, 16, true);
	dv.setUint16(20, 1, true); // PCM
	dv.setUint16(22, 1, true); // mono
	dv.setUint32(24, rate, true);
	dv.setUint32(28, rate * 2, true);
	dv.setUint16(32, 2, true);
	dv.setUint16(34, 16, true);
	str(36, "data");
	dv.setUint32(40, data.length, true);
	out.set(data, 44);
	return out;
}

// The OpenRouter stub: transcription returns a fixed sentence, the router answers it directly.
type Msg = { role: string; content: unknown };
Bun.serve({
	hostname: "127.0.0.1",
	port: STUB_PORT,
	async fetch(req) {
		const path = new URL(req.url).pathname;
		if (path.endsWith("/audio/transcriptions"))
			return Response.json({ text: "What time is it?" });
		if (!path.endsWith("/chat/completions"))
			return new Response("not found", { status: 404 });
		const body = (await req.json()) as { messages: Msg[] };
		const audio = body.messages.some(
			(m) =>
				Array.isArray(m.content) &&
				m.content.some((p: { type?: string }) => p.type === "input_audio"),
		);
		const system = String(body.messages[0]?.content ?? "");
		const content = audio
			? "What time is it?"
			: system.startsWith("Summarise")
				? "The time."
				: "It is noon (stub router).";
		return Response.json({
			choices: [{ message: { content } }],
			usage: { cost: 0 },
		});
	},
});

Object.assign(process.env, {
	NODE_ENV: "test",
	HOST: "127.0.0.1",
	PORT: String(PORT),
	PUBLIC_URL: `http://127.0.0.1:${PORT}`,
	DATA_DIR: join(RUN_DIR, "data"),
	TARGETS_FILE: join(RUN_DIR, "targets.yaml"),
	AGENT_HOME: join(RUN_DIR, "agent-home"),
	WORKSPACE_DIR: join(RUN_DIR, "workspace"),
	AGENT_ISOLATION: "none",
	EMAIL_OUTBOX: join(RUN_DIR, "outbox.jsonl"),
	OPENROUTER_API_KEY: "stub",
	OPENROUTER_BASE_URL: `http://127.0.0.1:${STUB_PORT}/api/v1`,
	LOG_LEVEL: "info",
});
delete process.env.RESEND_API_KEY;

// The owner's pairing code (the owner then invites people from Household). Written before the
// server listens, so it exists once the test starts.
const { loadEnv } = await import("../src/config.ts");
const { openDb } = await import("../src/db.ts");
const { createPairingCode } = await import("../src/auth/tokens.ts");
const db = openDb(loadEnv().dbPath);
writeFileSync(
	join(RUN_DIR, "owner-code.txt"),
	createPairingCode(db, 1, "Owner (e2e)", 30).code,
);
db.close();

await import("../src/main.ts");
