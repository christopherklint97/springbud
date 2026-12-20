import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export type AudioKind = {
	format: "m4a" | "webm" | "ogg" | "wav" | "mp3";
	mime: string;
};

/**
 * Detects the container from the first bytes; the client's Content-Type is not trusted.
 * Safari records audio/mp4 (AAC), Chrome and Firefox audio/webm or audio/ogg (Opus).
 */
export function sniffAudio(bytes: Uint8Array): AudioKind | null {
	const ascii = (from: number, to: number) =>
		String.fromCharCode(...bytes.subarray(from, to));
	if (bytes.length < 12) return null;
	if (ascii(4, 8) === "ftyp") return { format: "m4a", mime: "audio/mp4" };
	if (
		bytes[0] === 0x1a &&
		bytes[1] === 0x45 &&
		bytes[2] === 0xdf &&
		bytes[3] === 0xa3
	)
		return { format: "webm", mime: "audio/webm" };
	if (ascii(0, 4) === "OggS") return { format: "ogg", mime: "audio/ogg" };
	if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE")
		return { format: "wav", mime: "audio/wav" };
	if (
		ascii(0, 3) === "ID3" ||
		(bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)
	)
		return { format: "mp3", mime: "audio/mpeg" };
	return null;
}

export function ensureAudioDir(dir: string): void {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Writes the audio as <dir>/<noteKey>.<ext>, mode 600. Returns the path. */
export async function saveAudio(
	dir: string,
	key: string,
	kind: AudioKind,
	bytes: Uint8Array,
): Promise<string> {
	ensureAudioDir(dir);
	const path = join(dir, `${key}.${kind.format}`);
	await Bun.write(path, bytes);
	chmodSync(path, 0o600);
	return path;
}

export function deleteAudio(path: string | null): void {
	if (path) rmSync(path, { force: true });
}
