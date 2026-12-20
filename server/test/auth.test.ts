import { describe, expect, test } from "bun:test";
import {
	authenticate,
	createPairingCode,
	listDevices,
	normalizePairingCode,
	redeemPairingCode,
	revokeDevice,
	sha256,
} from "../src/auth/tokens.ts";
import { openDb } from "../src/db.ts";
import { harness, req } from "./helpers.ts";

describe("pairing codes", () => {
	test("a code is single use and becomes a hashed device token", () => {
		const db = openDb(":memory:");
		const { code } = createPairingCode(db, 1, "iPhone", 10);
		expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

		const res = redeemPairingCode(
			db,
			code.toLowerCase().replace("-", " "),
			"My phone",
		);
		expect(res).not.toBeNull();
		expect(res?.token).toMatch(/^sb_[A-Za-z0-9_-]{43}$/);
		expect(res?.device.name).toBe("My phone");

		// Only hashes are stored: neither the code nor the token appears in the database.
		const dump = JSON.stringify([
			db.query("SELECT * FROM devices").all(),
			db.query("SELECT * FROM pairing_codes").all(),
		]);
		expect(dump).not.toContain(res?.token as string);
		expect(dump).not.toContain(code);
		expect(dump).toContain(sha256(res?.token as string));

		expect(redeemPairingCode(db, code, undefined)).toBeNull();
	});

	test("an expired code does not work", () => {
		const db = openDb(":memory:");
		const t0 = Date.parse("2026-12-20T12:00:00Z");
		const { code } = createPairingCode(db, 1, "x", 10, t0);
		expect(redeemPairingCode(db, code, undefined, t0 + 11 * 60_000)).toBeNull();
	});

	test("look-alike characters are normalised", () => {
		expect(normalizePairingCode("ab0o-1il")).toBe("AB00111");
	});
});

describe("device tokens", () => {
	test("authenticate, list and revoke", () => {
		const db = openDb(":memory:");
		const { code } = createPairingCode(db, 1, "Watch", 10);
		const paired = redeemPairingCode(db, code, undefined);
		const token = paired?.token as string;
		expect(authenticate(db, token)?.device.name).toBe("Watch");
		expect(authenticate(db, token)?.user.id).toBe(1);
		expect(authenticate(db, `${token}x`)).toBeNull();
		expect(authenticate(db, "not-a-token")).toBeNull();
		expect(listDevices(db, 1)).toHaveLength(1);
		expect(listDevices(db, 2)).toHaveLength(0);

		expect(revokeDevice(db, "abc", 1)).toBeNull(); // too short a prefix
		// Another user cannot revoke it.
		expect(
			revokeDevice(db, paired?.device.id.slice(0, 8) as string, 2),
		).toBeNull();
		const revoked = revokeDevice(
			db,
			paired?.device.id.slice(0, 8) as string,
			1,
		);
		expect(revoked?.id).toBe(paired?.device.id as string);
		expect(authenticate(db, token)).toBeNull();
	});
});

describe("HTTP auth", () => {
	test("pair over HTTP, then use the token; revoking it locks the device out", async () => {
		const h = harness();
		const { code } = createPairingCode(h.db, 1, "Browser", 10);
		const res = await h.app.fetch(
			req("/v1/pair", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code, name: "Test phone" }),
			}),
		);
		expect(res.status).toBe(201);
		const { token, device } = (await res.json()) as {
			token: string;
			device: { id: string };
		};

		const me = await h.app.fetch(req("/v1/me", { token }));
		expect(me.status).toBe(200);

		const del = await h.app.fetch(
			req(`/v1/devices/${device.id}`, { method: "DELETE", token }),
		);
		expect(del.status).toBe(200);
		expect((await h.app.fetch(req("/v1/me", { token }))).status).toBe(401);
	});

	test("a revoked device's event stream closes before the next event", async () => {
		const h = harness();
		const { code } = createPairingCode(h.db, 1, "x", 10);
		const paired = redeemPairingCode(h.db, code, undefined);
		const res = await h.app.fetch(req("/v1/events", { token: paired?.token }));
		expect(res.status).toBe(200);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		const first = new TextDecoder().decode((await reader.read()).value);
		expect(first).toContain(": connected");
		revokeDevice(h.db, paired?.device.id as string, null);
		h.events.publish(1, { id: "n1", status: "done" } as never);
		const next = await reader.read();
		expect(next.done).toBe(true);
	});

	test("pairing attempts are rate limited", async () => {
		const h = harness();
		const statuses: number[] = [];
		for (let i = 0; i < 7; i++) {
			const res = await h.app.fetch(
				req("/v1/pair", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ code: "AAAA-AAAA" }),
				}),
			);
			statuses.push(res.status);
		}
		expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
		expect(statuses.slice(5)).toEqual([429, 429]);
		// Even a valid code is refused while limited.
		const { code } = createPairingCode(h.db, 1, "x", 10);
		const res = await h.app.fetch(
			req("/v1/pair", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code }),
			}),
		);
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).not.toBeNull();
	});

	test("auth failures are rate limited", async () => {
		const h = harness();
		let last = 0;
		for (let i = 0; i < 21; i++) {
			last = (await h.app.fetch(req("/v1/notes", { token: `sb_wrong${i}` })))
				.status;
		}
		expect(last).toBe(429);
	});

	test("health needs no auth; the API does", async () => {
		const h = harness();
		const health = await h.app.fetch(req("/healthz"));
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ ok: true, version: "test" });
		expect(health.headers.get("content-security-policy")).toContain(
			"default-src 'none'",
		);
		expect((await h.app.fetch(req("/v1/notes"))).status).toBe(401);
	});
});
