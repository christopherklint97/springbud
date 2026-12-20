// The "Connections" screen (each user their own): sign the agent CLIs in with the user's own
// accounts. The server runs each CLI's own sign-in and relays its link and code prompt here.
import type { Strings } from "./i18n.ts";

type LoginView = {
	provider: "claude" | "codex";
	state:
		| "starting"
		| "open_link"
		| "verifying"
		| "done"
		| "failed"
		| "cancelled";
	url: string | null;
	userCode: string | null;
	needsCode: boolean;
	method: string;
	error: string | null;
};
type Agent = {
	provider: "claude" | "codex";
	connected: boolean;
	method: string | null;
	plan: string | null;
	error: string | null;
	login: LoginView | null;
};

export type Ui = {
	t: () => Strings;
	h: <K extends keyof HTMLElementTagNameMap>(
		tag: K,
		props?: Record<string, string | boolean | ((e: Event) => void)>,
		...children: (Node | string | null | false)[]
	) => HTMLElementTagNameMap[K];
	api: <T>(path: string, init?: RequestInit) => Promise<T>;
	flash: (text: string) => void;
};

const LIVE = new Set(["starting", "open_link", "verifying"]);
let agents: Agent[] = [];
let pollTimer = 0;
const consoleChoice: Record<string, boolean> = {};
/** The setup guide shows one CLI per step; null: all of them (Connections). */
let only: Agent["provider"] | null = null;

export function setAgentFilter(provider: Agent["provider"] | null): void {
	only = provider;
}

function post(body: unknown): RequestInit {
	return {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

export async function loadAgents(ui: Ui): Promise<void> {
	try {
		agents = (await ui.api<{ agents: Agent[] }>("/v1/connections/agents"))
			.agents;
	} catch (err) {
		ui.flash((err as Error).message);
	}
	renderAgents(ui);
}

function schedulePoll(ui: Ui): void {
	clearTimeout(pollTimer);
	if (!agents.some((a) => a.login && LIVE.has(a.login.state))) return;
	pollTimer = window.setTimeout(async () => {
		for (const a of agents) {
			if (!a.login || !LIVE.has(a.login.state)) continue;
			try {
				const res = await ui.api<{ login: LoginView | null }>(
					`/v1/connections/agents/${a.provider}/login`,
				);
				a.login = res.login;
				if (res.login?.state === "done") {
					await loadAgents(ui);
					return;
				}
			} catch {}
		}
		renderAgents(ui);
	}, 2000);
}

function label(t: Strings, p: Agent["provider"]): [string, string] {
	return p === "claude"
		? [t.agentClaude, t.agentClaudeCli]
		: [t.agentChatgpt, t.agentCodexCli];
}

function loginPanel(ui: Ui, a: Agent): HTMLElement | null {
	const { h } = ui;
	const t = ui.t();
	const l = a.login;
	if (!l || l.state === "done" || l.state === "cancelled") return null;
	const box = h("div", { class: "login", "aria-live": "polite" });
	const cancel = h(
		"button",
		{
			type: "button",
			onclick: async () => {
				await ui
					.api(`/v1/connections/agents/${a.provider}/login`, {
						method: "DELETE",
					})
					.catch(() => {});
				await loadAgents(ui);
			},
		},
		t.cancel,
	);
	if (l.state === "starting")
		box.append(h("p", { class: "muted" }, t.loginStarting), cancel);
	if (l.state === "verifying")
		box.append(h("p", { class: "muted" }, t.loginVerifying));
	if (l.state === "failed")
		box.append(h("p", { class: "warn" }, l.error ?? t.loginFailed));
	if (l.state === "open_link" && l.url) {
		box.append(
			h("p", {}, t.loginStep1),
			h(
				"a",
				{
					class: "button primary",
					href: l.url,
					target: "_blank",
					rel: "noopener noreferrer",
				},
				t.loginOpen,
			),
		);
		if (l.userCode) {
			box.append(
				h("p", {}, t.loginStep2Device),
				h("p", { class: "device-code" }, l.userCode),
				h("p", { class: "muted" }, t.loginDeviceHint),
				cancel,
			);
		} else if (l.needsCode) {
			const input = h("input", {
				id: `code-${a.provider}`,
				autocomplete: "off",
				autocapitalize: "off",
				spellcheck: "false",
				placeholder: t.loginCodePlaceholder,
			});
			const form = h(
				"form",
				{
					onsubmit: async (e) => {
						e.preventDefault();
						const code = input.value.trim();
						input.value = "";
						if (!code) return;
						try {
							const res = await ui.api<{ login: LoginView }>(
								`/v1/connections/agents/${a.provider}/login/code`,
								post({ code }),
							);
							a.login = res.login;
						} catch (err) {
							ui.flash((err as Error).message);
						}
						renderAgents(ui);
					},
				},
				h("label", { for: `code-${a.provider}` }, t.loginStep2Code),
				input,
				h(
					"div",
					{ class: "actions" },
					h("button", { class: "primary", type: "submit" }, t.loginSend),
					cancel,
				),
			);
			box.append(form);
		}
	}
	return box;
}

export function renderAgents(ui: Ui): void {
	const box = document.querySelector("#agents");
	if (!box) return;
	const { h } = ui;
	const t = ui.t();
	box.replaceChildren(
		...(only
			? []
			: [h("h3", {}, t.accounts), h("p", { class: "muted" }, t.accountsHelp)]),
	);
	for (const a of agents.filter((x) => !only || x.provider === only)) {
		const [name, cli] = label(t, a.provider);
		const live = a.login && LIVE.has(a.login.state);
		const status = a.connected
			? `${t.connected}${a.method ? ` · ${a.method}` : ""}${a.plan ? ` · ${a.plan}` : ""}`
			: (a.error ?? t.notConnected);
		const row = h(
			"div",
			{ class: "target" },
			h("strong", {}, name),
			h("span", { class: "muted" }, ` · ${cli}`),
			h("p", { class: a.connected ? "ok" : "muted" }, status),
		);
		if (!live) {
			const actions = h("div", { class: "actions" });
			if (a.provider === "claude" && !a.connected) {
				const select = h(
					"select",
					{
						id: "claude-method",
						"aria-label": t.loginMethod,
						onchange: (e) => {
							consoleChoice.claude =
								(e.target as HTMLSelectElement).value === "console";
						},
					},
					h(
						"option",
						{ value: "subscription", selected: !consoleChoice.claude },
						t.loginSubscription,
					),
					h(
						"option",
						{ value: "console", selected: Boolean(consoleChoice.claude) },
						t.loginConsole,
					),
				);
				row.append(select);
			}
			actions.append(
				h(
					"button",
					{
						type: "button",
						class: a.connected ? "" : "primary",
						onclick: async () => {
							try {
								const res = await ui.api<{ login: LoginView }>(
									`/v1/connections/agents/${a.provider}/login`,
									post({
										method: consoleChoice[a.provider]
											? "console"
											: "subscription",
									}),
								);
								a.login = res.login;
							} catch (err) {
								ui.flash((err as Error).message);
							}
							renderAgents(ui);
						},
					},
					a.connected ? t.reconnect : t.connect,
				),
			);
			if (a.connected) {
				actions.append(
					h(
						"button",
						{
							type: "button",
							class: "danger-inline",
							onclick: async () => {
								if (!confirm(t.disconnectConfirm)) return;
								try {
									await ui.api(`/v1/connections/agents/${a.provider}/logout`, {
										method: "POST",
									});
								} catch (err) {
									ui.flash((err as Error).message);
								}
								await loadAgents(ui);
							},
						},
						t.disconnect,
					),
				);
			}
			row.append(actions);
		}
		const panel = loginPanel(ui, a);
		if (panel) row.append(panel);
		box.append(row);
	}
	schedulePoll(ui);
}
