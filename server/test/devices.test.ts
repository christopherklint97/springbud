import { describe, expect, test } from "bun:test";
import { authenticate } from "../src/auth/tokens.ts";
import { type Harness, harness, pairDevice, req, user } from "./helpers.ts";

async function api<T = Record<string, unknown>>(
	h: Harness,
	token: string | undefined,
	path: string,
	init: { method?: string; json?: unknown } = {},
): Promise<{ status: number; body: T }> {
	const res = await h.app.fetch(
		req(path, {
			method: init.method ?? (init.json === undefined ? "GET" : "POST"),
			token,
			...(init.json !== undefined
				? {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(init.json),
					}
				: {}),
		}),
	);
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

type Paired = {
	token: string;
	device: { id: string; name: string };
	user: { id: number; name: string };
	isAdmin: boolean;
};

function pushRow(h: Harness, deviceId: string) {
	return h.db
		.query(
			"SELECT push_token, push_environment, push_topic, push_updated_at FROM devices WHERE id = ?",
		)
		.get(deviceId);
}

const APNS_TOKEN = "AB".repeat(32);

describe("POST /v1/devices/companion", () => {
	test("mints a device and token for the caller's own user, shaped like pairing", async () => {
		const h = harness();
		const member = user(h, "Member");
		const phone = pairDevice(h, { user: member, name: "iPhone" });

		const res = await api<Paired>(h, phone.token, "/v1/devices/companion", {
			json: { name: "  Apple Watch  " },
		});
		expect(res.status).toBe(201);
		expect(res.body.token).toMatch(/^sb_[A-Za-z0-9_-]{43}$/);
		expect(res.body.device.name).toBe("Apple Watch");
		expect(res.body.user).toEqual({ id: member.id, name: "Member" });
		expect(res.body.isAdmin).toBe(false);
		expect(Object.keys(res.body).sort()).toEqual([
			"device",
			"isAdmin",
			"token",
			"user",
		]);

		// The watch's token works on its own, as the same user; the phone's still does too.
		const watch = authenticate(h.db, res.body.token, h.clock.now);
		expect(watch?.device.id).toBe(res.body.device.id);
		expect(watch?.user.id).toBe(member.id);
		expect(authenticate(h.db, phone.token, h.clock.now)?.device.id).toBe(
			phone.device.id,
		);
		const list = await api<{ devices: { id: string }[] }>(
			h,
			res.body.token,
			"/v1/devices",
		);
		expect(list.body.devices.map((d) => d.id).sort()).toEqual(
			[phone.device.id, res.body.device.id].sort(),
		);
		// Only the hash is stored.
		expect(
			JSON.stringify(h.db.query("SELECT * FROM devices").all()),
		).not.toContain(res.body.token);
	});

	test("an admin's companion reports isAdmin; long names are cut to 64", async () => {
		const h = harness();
		const phone = pairDevice(h);
		const res = await api<Paired>(h, phone.token, "/v1/devices/companion", {
			json: { name: "W".repeat(100) },
		});
		expect(res.status).toBe(201);
		expect(res.body.isAdmin).toBe(true);
		expect(res.body.user.id).toBe(1);
		expect(res.body.device.name).toBe("W".repeat(64));
	});

	test("needs a device token and a name", async () => {
		const h = harness();
		const phone = pairDevice(h);
		expect(
			(
				await api(h, undefined, "/v1/devices/companion", {
					json: { name: "Watch" },
				})
			).status,
		).toBe(401);
		for (const json of [{}, { name: "   " }, { name: 42 }]) {
			const res = await api(h, phone.token, "/v1/devices/companion", { json });
			expect(res.status).toBe(400);
		}
		const raw = await h.app.fetch(
			req("/v1/devices/companion", {
				method: "POST",
				token: phone.token,
				body: "not json",
			}),
		);
		expect(raw.status).toBe(400);
		expect(h.db.query("SELECT COUNT(*) AS n FROM devices").get()).toEqual({
			n: 1,
		});
	});

	test("rate limited per user", async () => {
		const h = harness();
		const phone = pairDevice(h);
		const other = pairDevice(h, { user: user(h, "Member") });
		const statuses: number[] = [];
		for (let i = 0; i < 11; i++) {
			statuses.push(
				(
					await api(h, phone.token, "/v1/devices/companion", {
						json: { name: `Watch ${i}` },
					})
				).status,
			);
		}
		expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
		const limited = await h.app.fetch(
			req("/v1/devices/companion", {
				method: "POST",
				token: phone.token,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "Watch" }),
			}),
		);
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).not.toBeNull();
		// Another user is not affected; an hour later the first one may again.
		expect(
			(
				await api(h, other.token, "/v1/devices/companion", {
					json: { name: "Watch" },
				})
			).status,
		).toBe(201);
		h.clock.now += 60 * 60_000;
		expect(
			(
				await api(h, phone.token, "/v1/devices/companion", {
					json: { name: "Watch" },
				})
			).status,
		).toBe(201);
	});
});

describe("/v1/devices/push-token", () => {
	test("stores and clears the APNs token of the calling device only", async () => {
		const h = harness();
		const phone = pairDevice(h, { name: "iPhone" });
		const watch = pairDevice(h, { name: "Watch" });

		const set = await api(h, phone.token, "/v1/devices/push-token", {
			json: {
				token: APNS_TOKEN,
				environment: "development",
				topic: "com.example.springbud",
			},
		});
		expect(set.status).toBe(204);
		expect(pushRow(h, phone.device.id)).toEqual({
			push_token: APNS_TOKEN.toLowerCase(),
			push_environment: "development",
			push_topic: "com.example.springbud",
			push_updated_at: h.clock.now,
		});
		expect(pushRow(h, watch.device.id)).toEqual({
			push_token: null,
			push_environment: null,
			push_topic: null,
			push_updated_at: null,
		});
		// The token is not handed out in the device list.
		const list = await api(h, watch.token, "/v1/devices");
		expect(JSON.stringify(list.body)).not.toContain(APNS_TOKEN.toLowerCase());

		// A new token replaces the old one.
		const replaced = await api(h, phone.token, "/v1/devices/push-token", {
			json: {
				token: "0".repeat(200),
				environment: "production",
				topic: "com.example.springbud.watchkitapp",
			},
		});
		expect(replaced.status).toBe(204);
		expect(pushRow(h, phone.device.id)).toMatchObject({
			push_token: "0".repeat(200),
			push_environment: "production",
			push_topic: "com.example.springbud.watchkitapp",
		});

		// The same install paired again: the old device row loses the token.
		const moved = await api(h, watch.token, "/v1/devices/push-token", {
			json: {
				token: "0".repeat(200),
				environment: "production",
				topic: "com.example.springbud.watchkitapp",
			},
		});
		expect(moved.status).toBe(204);
		expect(pushRow(h, watch.device.id)).toMatchObject({
			push_token: "0".repeat(200),
		});
		expect(pushRow(h, phone.device.id)).toMatchObject({ push_token: null });

		const del = await h.app.fetch(
			req("/v1/devices/push-token", { method: "DELETE", token: phone.token }),
		);
		expect(del.status).toBe(204);
		expect(pushRow(h, phone.device.id)).toEqual({
			push_token: null,
			push_environment: null,
			push_topic: null,
			push_updated_at: null,
		});
	});

	test("validates token, environment and topic", async () => {
		const h = harness();
		const phone = pairDevice(h);
		const good = {
			token: APNS_TOKEN,
			environment: "production",
			topic: "com.example.app",
		};
		const bad = [
			{ ...good, token: "ab".repeat(31) }, // 62 chars
			{ ...good, token: "a".repeat(201) },
			{ ...good, token: `${"g".repeat(64)}` },
			{ ...good, token: 123 },
			{ ...good, environment: "sandbox" },
			{ ...good, environment: undefined },
			{ ...good, topic: "nodots" },
			{ ...good, topic: "com.example app" },
			{ ...good, topic: `com.${"a".repeat(200)}` },
			{ ...good, topic: undefined },
		];
		for (const json of bad) {
			const res = await api(h, phone.token, "/v1/devices/push-token", {
				json,
			});
			expect(res.status).toBe(400);
		}
		expect(pushRow(h, phone.device.id)).toMatchObject({ push_token: null });
		expect(
			(await api(h, undefined, "/v1/devices/push-token", { json: good }))
				.status,
		).toBe(401);
		expect(
			(await api(h, phone.token, "/v1/devices/push-token", { json: good }))
				.status,
		).toBe(204);
	});
});
