import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Server } from "bun";
import {
	defaultGateway,
	normalizeIp,
	parseTrustedProxies,
} from "../src/config.ts";
import { restrictAgentEgress } from "../src/users/egress.ts";
import { harness, req, testEnv } from "./helpers.ts";

const ROUTES = `Iface	Destination	Gateway 	Flags	RefCnt	Use	Metric	Mask		MTU	Window	IRTT
eth0	00000000	01001EAC	0003	0	0	0	00000000	0	0	0
eth0	00001EAC	00000000	0001	0	0	0	0000FFFF	0	0	0
`;

const SCRIPT = join(import.meta.dir, "..", "docker", "springbud-egress");

function fakeServer(address: string): Server<unknown> {
	return { requestIP: () => ({ address, family: "IPv4", port: 1 }) } as never;
}

describe("trusted proxies", () => {
	test("the default gateway is read from the route table", () => {
		expect(defaultGateway(ROUTES)).toBe("172.30.0.1");
		expect(defaultGateway("Iface\tDestination\n")).toBeNull();
	});

	test("gateway resolves to the container's gateway; IPv4-mapped addresses are normalized", () => {
		expect([...parseTrustedProxies("127.0.0.1,::1", () => "")]).toEqual([
			"127.0.0.1",
			"::1",
		]);
		expect([...parseTrustedProxies("gateway", () => ROUTES)]).toEqual([
			"172.30.0.1",
		]);
		expect(normalizeIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
		expect(() => parseTrustedProxies("gateway", () => "")).toThrow(
			/no default gateway/,
		);
		expect(() => parseTrustedProxies("example.com", () => "")).toThrow(
			/not an IP address/,
		);
	});

	test("the default trusts loopback only", () => {
		expect([...testEnv().trustedProxies]).toEqual(["127.0.0.1", "::1"]);
	});

	test("CF-Connecting-IP counts only from a trusted peer", async () => {
		const h = harness({ env: { TRUSTED_PROXIES: "172.30.0.1" } });
		const hit = (peer: string, cf: string) =>
			h.app.fetch(
				req("/v1/notes", {
					token: "sb_wrong",
					headers: { "CF-Connecting-IP": cf },
				}),
				fakeServer(peer),
			);
		// From the trusted gateway, each visitor (by header) has their own limit.
		for (let i = 0; i < 20; i++) await hit("172.30.0.1", "203.0.113.7");
		expect((await hit("172.30.0.1", "203.0.113.7")).status).toBe(429);
		expect((await hit("172.30.0.1", "203.0.113.8")).status).toBe(401);
		// From any other peer the header is ignored: the peer itself is limited.
		for (let i = 0; i < 20; i++) await hit("172.30.0.9", `198.51.100.${i}`);
		expect((await hit("172.30.0.9", "198.51.100.99")).status).toBe(429);
	});
});

describe("agent egress", () => {
	test("the helper runs through sudo with the apps proxy port", async () => {
		const calls: string[][] = [];
		await restrictAgentEgress({
			helper: "/usr/local/sbin/springbud-egress",
			appsProxyPort: 3311,
			exec: async (argv) => {
				calls.push(argv);
				return { code: 0, out: "" };
			},
		});
		expect(calls).toEqual([
			["sudo", "-n", "/usr/local/sbin/springbud-egress", "3311"],
		]);
	});

	test("a failing helper is an error (the server then stops)", async () => {
		await expect(
			restrictAgentEgress({
				helper: "/x",
				appsProxyPort: 3311,
				exec: async () => ({ code: 1, out: "Operation not permitted" }),
			}),
		).rejects.toThrow(/could not be applied.*Operation not permitted/);
	});

	test("the rules limit only the agent accounts, to the internet and the apps proxy", () => {
		const p = Bun.spawnSync(["sh", SCRIPT, "--print", "3311"]);
		expect(p.exitCode).toBe(0);
		const rules = p.stdout.toString();
		expect(rules).toContain("meta skuid != 20000-29999 accept");
		expect(rules).toContain("ip daddr 127.0.0.1 tcp dport 3311 accept");
		expect(rules).toContain("meta nfproto ipv6 reject");
		for (const net of [
			"10.0.0.0/8",
			"100.64.0.0/10",
			"127.0.0.0/8",
			"169.254.0.0/16",
			"172.16.0.0/12",
			"192.168.0.0/16",
		])
			expect(rules).toContain(net);
		// The proxy exception comes before the loopback block.
		expect(rules.indexOf("dport 3311 accept")).toBeLessThan(
			rules.indexOf("127.0.0.0/8"),
		);
	});

	test("the helper rejects a bad port", () => {
		for (const bad of ["", "0", "abc", "70000", "3311;x"]) {
			const p = Bun.spawnSync(["sh", SCRIPT, "--print", bad]);
			expect(p.exitCode).not.toBe(0);
		}
	});
});
