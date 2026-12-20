import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { getNote, type NoteView } from "../src/notes/store.ts";
import {
	fakeM4a,
	type Harness,
	harness,
	pairDevice as pair,
	req,
} from "./helpers.ts";

function pairDevice(h: Harness): string {
	return pair(h).token;
}

function upload(
	h: Harness,
	token: string,
	key: string,
	opts: {
		audio?: Uint8Array<ArrayBuffer>;
		fields?: Record<string, string>;
	} = {},
) {
	const form = new FormData();
	form.append(
		"audio",
		new Blob([opts.audio ?? fakeM4a()], { type: "audio/mp4" }),
		"note.m4a",
	);
	for (const [k, v] of Object.entries(opts.fields ?? {})) form.append(k, v);
	return h.app.fetch(
		req("/v1/notes", {
			method: "POST",
			body: form,
			token,
			headers: { "Idempotency-Key": key },
		}),
	);
}

describe("POST /v1/notes", () => {
	test("returns 202 at once; a retry with the same key returns the same note", async () => {
		const h = harness();
		const token = pairDevice(h);
		h.pipeline.stop(); // keep the note queued for this test

		const first = await upload(
			h,
			token,
			"11111111-2222-3333-4444-555555555555",
		);
		expect(first.status).toBe(202);
		const note = (await first.json()) as NoteView & { duplicate: boolean };
		expect(note.status).toBe("queued");
		expect(note.duplicate).toBe(false);
		expect(first.headers.get("location")).toBe(`/v1/notes/${note.id}`);

		const again = await upload(
			h,
			token,
			"11111111-2222-3333-4444-555555555555",
		);
		expect(again.status).toBe(200);
		const dup = (await again.json()) as NoteView & { duplicate: boolean };
		expect(dup.id).toBe(note.id);
		expect(dup.duplicate).toBe(true);
		expect(h.db.query("SELECT COUNT(*) AS n FROM notes").get()).toEqual({
			n: 1,
		});

		// The stored audio is private to the server process.
		const row = getNote(h.db, note.id);
		expect(row?.audio_path && existsSync(row.audio_path)).toBe(true);
		const mode =
			(await Bun.file(row?.audio_path as string).stat()).mode & 0o777;
		expect(mode).toBe(0o600);
	});

	test("the same key from another of the user's devices returns the existing note", async () => {
		// A watch uploads itself; after a timeout its phone relays the same recording.
		const h = harness();
		h.pipeline.stop();
		const watch = pairDevice(h);
		const phone = pairDevice(h);
		const key = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
		const first = await upload(h, watch, key);
		expect(first.status).toBe(202);
		const n1 = (await first.json()) as NoteView;
		const relayed = await upload(h, phone, key);
		expect(relayed.status).toBe(200);
		const n2 = (await relayed.json()) as NoteView & { duplicate: boolean };
		expect(n2.id).toBe(n1.id);
		expect(n2.duplicate).toBe(true);
		expect(h.db.query("SELECT COUNT(*) AS n FROM notes").get()).toEqual({
			n: 1,
		});
	});

	test("rejects missing keys, unknown formats, oversize audio and unknown targets", async () => {
		const h = harness({ env: { MAX_AUDIO_BYTES: "5000" } });
		h.pipeline.stop();
		const token = pairDevice(h);
		const form = new FormData();
		form.append("audio", new Blob([fakeM4a()]), "a.m4a");
		const noKey = await h.app.fetch(
			req("/v1/notes", { method: "POST", body: form, token }),
		);
		expect(noKey.status).toBe(400);

		const text = new TextEncoder().encode(
			"#!/bin/sh\necho not audio, honest\n",
		);
		expect(
			(await upload(h, token, "key-00000001", { audio: text })).status,
		).toBe(415);
		expect(
			(await upload(h, token, "key-00000002", { audio: fakeM4a(6000) })).status,
		).toBe(413);
		expect(
			(await upload(h, token, "key-00000003", { fields: { target: "nope" } }))
				.status,
		).toBe(400);
		expect(
			(
				await upload(h, token, "key-00000004", {
					fields: { durationMs: "200000" },
				})
			).status,
		).toBe(413);
	});

	test("a transcript-only note can be sent as JSON", async () => {
		const h = harness();
		const token = pairDevice(h);
		const res = await h.app.fetch(
			req("/v1/notes", {
				method: "POST",
				token,
				headers: {
					"Content-Type": "application/json",
					"Idempotency-Key": "json-note-0001",
				},
				body: JSON.stringify({
					transcript: "What time is it?",
					language: "en",
				}),
			}),
		);
		expect(res.status).toBe(202);
		const { id } = (await res.json()) as NoteView;
		await h.pipeline.idle();
		const done = (await (
			await h.app.fetch(req(`/v1/notes/${id}`, { token }))
		).json()) as NoteView;
		expect(done.status).toBe("done");
		expect(done.target).toBe("router");
		expect(done.result).toBe("It is noon.");
		// No transcription call: the client transcript was used.
		expect(h.model.calls.some((c) => c.user === "[audio]")).toBe(false);
	});

	test("GET /v1/notes?since lists changes newest first", async () => {
		const h = harness();
		h.pipeline.stop();
		const token = pairDevice(h);
		await upload(h, token, "list-0000001");
		h.clock.now += 1000;
		await upload(h, token, "list-0000002");
		const all = (await (
			await h.app.fetch(req("/v1/notes", { token }))
		).json()) as {
			notes: NoteView[];
		};
		expect(all.notes).toHaveLength(2);
		expect(all.notes[0]?.createdAt > (all.notes[1]?.createdAt ?? "")).toBe(
			true,
		);
		const since = new Date(h.clock.now - 500).toISOString();
		const recent = (await (
			await h.app.fetch(
				req(`/v1/notes?since=${encodeURIComponent(since)}`, { token }),
			)
		).json()) as { notes: NoteView[] };
		expect(recent.notes).toHaveLength(1);
	});
});
