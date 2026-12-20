// Where the agent accounts may connect. The root-only helper (docker/springbud-egress) installs
// firewall rules in the container's own network namespace that let the users' agent accounts
// reach the internet and the apps proxy only: not the host, the services on its loopback, the
// local network or a tailnet. The server runs it through sudo once at start; when it fails, the
// server stops rather than run agents without the limit.
import { log } from "../log.ts";
import { type Exec, spawnExec } from "./accounts.ts";

export async function restrictAgentEgress(o: {
	helper: string;
	appsProxyPort: number;
	exec?: Exec;
}): Promise<void> {
	const exec = o.exec ?? spawnExec;
	const res = await exec(["sudo", "-n", o.helper, String(o.appsProxyPort)]);
	if (res.code !== 0)
		throw new Error(
			`the agent network limit could not be applied (${o.helper} exited ${res.code}): ${res.out.trim()}`,
		);
	log.info("agent network limited to the internet and the apps proxy", {
		appsProxyPort: o.appsProxyPort,
	});
}
