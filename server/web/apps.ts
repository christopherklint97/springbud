// "Connected apps" (each user their own): remote MCP servers the user signs in to once. Tokens
// stay on the server; this screen only starts sign-ins and sets which tools the router and each
// agent may use.
import type { Ui } from "./connections.ts";

type ToolView = {
	name: string;
	title: string | null;
	description: string | null;
	readOnly: boolean;
	approval: boolean;
};
type AppView = {
	id: string;
	name: string;
	preset: string | null;
	url: string;
	auth: "oauth" | "bearer" | "none";
	status: "pending" | "connected" | "needs_auth" | "error";
	error: string | null;
	scopes: string[];
	connectedAt: string | null;
	lastUsedAt: string | null;
	tools: ToolView[];
	permissions: Record<string, string[] | "*">;
};
type PresetView = {
	id: string;
	name: string;
	url: string;
	description: string;
	acceptsToken: boolean;
	ready: boolean;
	clientHelp: string | null;
	clientEnv: string | null;
	added: boolean;
};
type Connected = { app: AppView; authorizeUrl: string | null };

let apps: AppView[] = [];
let presets: PresetView[] = [];
let consumers: string[] = [];
let unavailable: string | null = null;
const openTools = new Set<string>();

function send(method: string, body: unknown): RequestInit {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

export async function loadApps(ui: Ui): Promise<void> {
	try {
		const list = await ui.api<{ apps: AppView[]; consumers: string[] }>(
			"/v1/apps",
		);
		apps = list.apps;
		consumers = list.consumers;
		presets = (await ui.api<{ presets: PresetView[] }>("/v1/apps/presets"))
			.presets;
		unavailable = null;
	} catch (err) {
		unavailable = (err as Error).message;
	}
	renderApps(ui);
}

/** After the provider's redirect back: say how it went. */
export function oauthResult(ui: Ui): boolean {
	const q = new URLSearchParams(location.search);
	const result = q.get("result");
	if (!result) return false;
	const t = ui.t();
	ui.flash(
		result === "connected"
			? t.appConnected
			: result === "denied"
				? t.appDenied
				: t.appConnectFailed,
	);
	history.replaceState(null, "", "/#connections");
	return true;
}

async function connected(ui: Ui, res: Connected): Promise<void> {
	// OAuth: the provider's consent page, in this tab; it comes back to /oauth/callback.
	if (res.authorizeUrl) {
		location.assign(res.authorizeUrl);
		return;
	}
	ui.flash(ui.t().appConnected);
	await loadApps(ui);
}

function when(iso: string | null): string {
	return iso ? new Date(iso).toLocaleString() : "—";
}

function tokenForm(
	ui: Ui,
	id: string,
	submit: (token: string) => Promise<void>,
): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const input = h("input", {
		id: `token-${id}`,
		type: "password",
		autocomplete: "off",
		spellcheck: "false",
		placeholder: t.appTokenPlaceholder,
	});
	return h(
		"form",
		{
			class: "token-form",
			onsubmit: async (e) => {
				e.preventDefault();
				const token = input.value.trim();
				input.value = "";
				if (token) await submit(token);
			},
		},
		h("label", { for: `token-${id}` }, t.appToken),
		input,
		h("button", { type: "submit" }, t.appUseToken),
	);
}

function permissionsTable(ui: Ui, a: AppView): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const label = (c: string) => (c === "router" ? t.router : c);
	const head = h(
		"tr",
		{},
		h("th", { scope: "col" }, t.appTool),
		...consumers.map((c) => h("th", { scope: "col" }, label(c))),
	);
	const allowed = (c: string, tool: string) => {
		const p = a.permissions[c];
		return p === "*" || (Array.isArray(p) && p.includes(tool));
	};
	const rows = a.tools.map((tool) =>
		h(
			"tr",
			{},
			h(
				"th",
				{ scope: "row", title: tool.description ?? "" },
				tool.title ?? tool.name,
				tool.approval
					? h("span", { class: "chip s-needs_approval" }, t.appAsks)
					: null,
				tool.readOnly
					? h("span", { class: "muted" }, ` · ${t.appReadOnly}`)
					: null,
			),
			...consumers.map((c) =>
				h(
					"td",
					{},
					h("input", {
						type: "checkbox",
						"aria-label": `${tool.name} · ${label(c)}`,
						checked: allowed(c, tool.name),
						onchange: async (e) => {
							const on = (e.target as HTMLInputElement).checked;
							const current = a.tools
								.map((x) => x.name)
								.filter((n) => allowed(c, n));
							const next = on
								? [...current, tool.name]
								: current.filter((n) => n !== tool.name);
							const all = next.length === a.tools.length;
							try {
								const res = await ui.api<{ app: AppView }>(
									`/v1/apps/${a.id}/permissions`,
									send("PUT", { consumer: c, tools: all ? "*" : next }),
								);
								Object.assign(a, res.app);
							} catch (err) {
								ui.flash((err as Error).message);
							}
							renderApps(ui);
						},
					}),
				),
			),
		),
	);
	return h(
		"table",
		{ class: "perms" },
		h("thead", {}, head),
		h("tbody", {}, ...rows),
	);
}

function appRow(ui: Ui, a: AppView): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const statusText =
		a.status === "connected"
			? t.connected
			: a.status === "needs_auth"
				? t.appNeedsAuth
				: a.status === "pending"
					? t.appPending
					: t.appError;
	const preset = presets.find((p) => p.id === a.preset);
	const row = h(
		"div",
		{ class: "target" },
		h("strong", {}, a.name),
		h("span", { class: "muted" }, ` · ${new URL(a.url).host}`),
		h(
			"p",
			{ class: a.status === "connected" ? "ok" : "warn" },
			statusText,
			a.error && a.status !== "connected" ? ` · ${a.error}` : "",
		),
		h(
			"p",
			{ class: "muted" },
			`${t.appLastUsed}: ${when(a.lastUsedAt)}`,
			a.scopes.length ? ` · ${t.appScopes}: ${a.scopes.join(", ")}` : "",
			` · ${t.appTools}: ${a.tools.length}`,
		),
	);
	const actions = h(
		"div",
		{ class: "actions" },
		h(
			"button",
			{
				type: "button",
				class: a.status === "connected" ? "" : "primary",
				onclick: async () => {
					try {
						await connected(
							ui,
							await ui.api<Connected>(
								`/v1/apps/${a.id}/connect`,
								send("POST", {}),
							),
						);
					} catch (err) {
						ui.flash((err as Error).message);
						await loadApps(ui);
					}
				},
			},
			t.reconnect,
		),
		a.status === "connected" &&
			h(
				"button",
				{
					type: "button",
					onclick: () => {
						if (openTools.has(a.id)) openTools.delete(a.id);
						else openTools.add(a.id);
						renderApps(ui);
					},
				},
				t.appPermissions,
			),
		h(
			"button",
			{
				type: "button",
				class: "danger-inline",
				onclick: async () => {
					if (!confirm(t.appRemoveConfirm)) return;
					try {
						await ui.api(`/v1/apps/${a.id}`, { method: "DELETE" });
					} catch (err) {
						ui.flash((err as Error).message);
					}
					await loadApps(ui);
				},
			},
			t.appRemove,
		),
	);
	row.append(actions);
	if ((a.auth === "bearer" || preset?.acceptsToken) && a.status !== "connected")
		row.append(
			tokenForm(ui, a.id, async (token) => {
				try {
					await connected(
						ui,
						await ui.api<Connected>(
							`/v1/apps/${a.id}/connect`,
							send("POST", { token }),
						),
					);
				} catch (err) {
					ui.flash((err as Error).message);
				}
			}),
		);
	if (openTools.has(a.id) && a.status === "connected") {
		row.append(
			h("p", { class: "muted" }, t.appPermissionsHelp),
			a.tools.length ? permissionsTable(ui, a) : h("p", {}, t.appNoTools),
		);
	}
	return row;
}

function addForm(ui: Ui): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const box = h("div", { class: "add-app" }, h("h4", {}, t.appAdd));
	const list = h("div", { class: "presets" });
	for (const p of presets.filter((x) => !x.added)) {
		const item = h(
			"div",
			{ class: "preset" },
			h("strong", {}, p.name),
			h("p", { class: "muted" }, p.description),
		);
		if (!p.ready && p.clientHelp)
			item.append(
				h(
					"p",
					{ class: "muted" },
					`${p.clientHelp} (${p.clientEnv} / …SECRET…)`,
				),
			);
		item.append(
			h(
				"button",
				{
					type: "button",
					class: "primary",
					disabled: !p.ready,
					onclick: async () => {
						try {
							await connected(
								ui,
								await ui.api<Connected>(
									"/v1/apps",
									send("POST", { preset: p.id }),
								),
							);
						} catch (err) {
							ui.flash((err as Error).message);
							await loadApps(ui);
						}
					},
				},
				t.connect,
			),
		);
		if (p.acceptsToken)
			item.append(
				tokenForm(ui, `preset-${p.id}`, async (token) => {
					try {
						await connected(
							ui,
							await ui.api<Connected>(
								"/v1/apps",
								send("POST", { preset: p.id, token }),
							),
						);
					} catch (err) {
						ui.flash((err as Error).message);
						await loadApps(ui);
					}
				}),
			);
		list.append(item);
	}
	const url = h("input", {
		id: "app-url",
		type: "url",
		placeholder: "https://example.com/mcp",
		required: true,
	});
	const name = h("input", { id: "app-name", placeholder: t.appName });
	const token = h("input", {
		id: "app-token",
		type: "password",
		autocomplete: "off",
		placeholder: t.appTokenOptional,
	});
	const custom = h(
		"form",
		{
			class: "custom-app",
			onsubmit: async (e) => {
				e.preventDefault();
				try {
					const body = {
						url: url.value.trim(),
						name: name.value.trim() || undefined,
						token: token.value.trim() || undefined,
					};
					token.value = "";
					await connected(
						ui,
						await ui.api<Connected>("/v1/apps", send("POST", body)),
					);
				} catch (err) {
					ui.flash((err as Error).message);
					await loadApps(ui);
				}
			},
		},
		h("label", { for: "app-url" }, t.appCustom),
		url,
		name,
		token,
		h("button", { type: "submit" }, t.appAddCustom),
	);
	box.append(list, custom);
	return box;
}

export function renderApps(ui: Ui): void {
	const box = document.querySelector("#apps");
	if (!box) return;
	const { h } = ui;
	const t = ui.t();
	box.replaceChildren(
		h("h3", {}, t.apps),
		h("p", { class: "muted" }, t.appsHelp),
	);
	if (unavailable) {
		box.append(h("p", { class: "warn" }, unavailable));
		return;
	}
	for (const a of apps) box.append(appRow(ui, a));
	box.append(addForm(ui));
}
