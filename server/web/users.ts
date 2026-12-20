// "Household" (admins only): add a person and show their pairing code, disable or delete them,
// set their daily limits and see whether their accounts and apps are connected. Never their
// notes or transcripts: the server does not send those to the admin.
import { renderSVG } from "uqr";
import type { Ui } from "./connections.ts";

type AdminUser = {
	id: number;
	name: string;
	isAdmin: boolean;
	disabled: boolean;
	account: string;
	devices: number;
	usage: { day: string; notes: number; costUsd: number };
	limits: { dailyNotes: number | null; dailySpendUsd: number | null };
	effectiveLimits: { notes: number; spendUsd: number };
	apps: { name: string; status: string }[];
	agents: { provider: string; connected: boolean }[] | null;
	email: string | null;
};
type Pairing = { code: string; link: string; expiresAt: string };
type Invite = { email: string; createdAt: string; joined: boolean };
type AccessRequest = {
	email: string;
	firstAt: string;
	lastAt: string;
	count: number;
};
type InviteList = {
	invites: Invite[];
	requests: AccessRequest[];
	email: boolean;
};

let users: AdminUser[] = [];
let error: string | null = null;
/** The pairing code just made for a user, shown until the list is drawn again for another. */
let pairing: { userId: number; p: Pairing } | null = null;
let me = 0;
let invites: InviteList | null = null;

function send(method: string, body: unknown): RequestInit {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

export async function loadUsers(ui: Ui, myId: number): Promise<void> {
	me = myId;
	try {
		const [u, i] = await Promise.all([
			ui.api<{ users: AdminUser[] }>("/v1/users"),
			ui.api<InviteList>("/v1/invites"),
		]);
		users = u.users;
		invites = i;
		error = null;
	} catch (err) {
		error = (err as Error).message;
	}
	renderUsers(ui);
}

/** Add, remove, approve or deny; the server answers with the whole list. */
async function inviteAction(
	ui: Ui,
	action: "" | "remove" | "approve" | "deny",
	email: string,
): Promise<void> {
	try {
		invites = await ui.api<InviteList>(
			`/v1/invites${action ? `/${action}` : ""}`,
			send("POST", { email }),
		);
		ui.flash(ui.t().saved);
		// An approval can be followed by a sign-in that creates a user: show them too.
		if (action === "approve" || action === "")
			users = (await ui.api<{ users: AdminUser[] }>("/v1/users")).users;
	} catch (err) {
		ui.flash((err as Error).message);
	}
	renderUsers(ui);
}

function invitesSection(ui: Ui, list: InviteList): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const day = (iso: string) => new Date(iso).toLocaleDateString();
	const box = h("div", { id: "invites" });
	box.append(h("h3", {}, t.requestsTitle));
	if (!list.requests.length)
		box.append(h("p", { class: "muted" }, t.requestsEmpty));
	for (const r of list.requests)
		box.append(
			h(
				"div",
				{ class: "target request" },
				h("strong", {}, r.email),
				h(
					"p",
					{ class: "muted" },
					`${t.requestAsked} ${day(r.firstAt)}${r.count > 1 ? ` (${r.count}×)` : ""}`,
				),
				h(
					"div",
					{ class: "actions" },
					h(
						"button",
						{
							type: "button",
							class: "primary",
							onclick: () => inviteAction(ui, "approve", r.email),
						},
						t.requestApprove,
					),
					h(
						"button",
						{
							type: "button",
							class: "danger-inline",
							onclick: () => inviteAction(ui, "deny", r.email),
						},
						t.requestDeny,
					),
				),
			),
		);
	box.append(
		h("h3", {}, t.invitesTitle),
		h("p", { class: "muted" }, list.email ? t.invitesHelp : t.invitesOff),
	);
	if (!list.invites.length)
		box.append(h("p", { class: "muted" }, t.invitesEmpty));
	for (const i of list.invites)
		box.append(
			h(
				"div",
				{ class: "target invite" },
				h("strong", {}, i.email),
				h(
					"span",
					{ class: "muted" },
					` · ${i.joined ? t.inviteJoined : t.invitePending}`,
				),
				h(
					"div",
					{ class: "actions" },
					h(
						"button",
						{
							type: "button",
							class: "danger-inline",
							onclick: () => {
								if (confirm(t.inviteRemoveConfirm))
									void inviteAction(ui, "remove", i.email);
							},
						},
						t.inviteRemove,
					),
				),
			),
		);
	const input = h("input", {
		id: "invite-email",
		type: "email",
		autocomplete: "off",
		inputmode: "email",
		autocapitalize: "off",
		spellcheck: "false",
		required: true,
		maxlength: "254",
	});
	box.append(
		h(
			"form",
			{
				class: "custom-app",
				onsubmit: (e) => {
					e.preventDefault();
					const email = input.value.trim();
					if (email) void inviteAction(ui, "", email);
				},
			},
			h("label", { for: "invite-email" }, t.inviteEmail),
			input,
			h("button", { type: "submit", class: "primary" }, t.inviteAdd),
		),
	);
	return box;
}

function replace(u: AdminUser): void {
	users = users.map((x) => (x.id === u.id ? { ...x, ...u } : x));
}

async function makePairing(ui: Ui, u: AdminUser): Promise<void> {
	try {
		const p = await ui.api<Pairing>(
			`/v1/users/${u.id}/pairing`,
			send("POST", {}),
		);
		pairing = { userId: u.id, p };
	} catch (err) {
		ui.flash((err as Error).message);
	}
	renderUsers(ui);
}

function pairingBox(ui: Ui, p: Pairing): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	// uqr draws the QR code as SVG; as an <img> data URL it stays inert (and fits the CSP).
	const img = h("img", {
		class: "qr",
		alt: p.link,
		width: "180",
		height: "180",
		src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderSVG(p.link, { border: 2 }))}`,
	});
	return h(
		"div",
		{ class: "login" },
		img,
		h("p", { class: "device-code" }, p.code),
		h("p", {}, h("a", { href: p.link }, p.link)),
		h(
			"p",
			{ class: "muted" },
			`${t.userPairHelp} ${new Date(p.expiresAt).toLocaleTimeString()}.`,
		),
	);
}

async function patch(
	ui: Ui,
	u: AdminUser,
	body: Record<string, unknown>,
): Promise<void> {
	try {
		const res = await ui.api<{ user: AdminUser }>(
			`/v1/users/${u.id}`,
			send("PATCH", body),
		);
		replace(res.user);
		ui.flash(ui.t().saved);
	} catch (err) {
		ui.flash((err as Error).message);
	}
	renderUsers(ui);
}

function limitsForm(ui: Ui, u: AdminUser): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const value = (v: number | null) => (v === null ? "" : String(v));
	const notes = h("input", {
		id: `notes-${u.id}`,
		type: "number",
		min: "0",
		step: "1",
		inputmode: "numeric",
		placeholder: String(u.effectiveLimits.notes),
		value: value(u.limits.dailyNotes),
	});
	const spend = h("input", {
		id: `spend-${u.id}`,
		type: "number",
		min: "0",
		step: "0.01",
		inputmode: "decimal",
		placeholder: String(u.effectiveLimits.spendUsd),
		value: value(u.limits.dailySpendUsd),
	});
	const num = (el: HTMLInputElement) =>
		el.value.trim() === "" ? null : Number(el.value);
	return h(
		"form",
		{
			class: "custom-app",
			onsubmit: (e) => {
				e.preventDefault();
				void patch(ui, u, {
					dailyNotes: num(notes),
					dailySpendUsd: num(spend),
				});
			},
		},
		h("label", { class: "muted" }, t.quotaHelp),
		h("label", { for: `notes-${u.id}` }, t.quotaNotes),
		notes,
		h("label", { for: `spend-${u.id}` }, t.quotaSpend),
		spend,
		h("button", { type: "submit" }, t.save),
	);
}

function userRow(ui: Ui, u: AdminUser): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const flags = [
		u.isAdmin ? t.adminBadge : null,
		u.disabled ? t.userDisabled : null,
	]
		.filter(Boolean)
		.join(", ");
	const used = `${u.devices} ${t.userDevices} · ${t.userToday}: ${u.usage.notes} ${t.userNotes}, $${u.usage.costUsd.toFixed(2)}`;
	const apps = u.apps.length
		? u.apps.map((a) => `${a.name} (${a.status})`).join(", ")
		: t.userNoApps;
	const row = h(
		"div",
		{ class: "target" },
		h("strong", {}, u.name),
		h(
			"span",
			{ class: "muted" },
			` · ${u.account}${flags ? ` · ${flags}` : ""}`,
		),
		u.email ? h("p", { class: "muted" }, u.email) : null,
		h("p", { class: "muted" }, used),
		h("p", { class: "muted" }, `${t.userApps}: ${apps}`),
	);
	if (u.agents)
		row.append(
			h(
				"p",
				{},
				u.agents
					.map(
						(a) =>
							`${a.provider === "claude" ? t.agentClaude : t.agentChatgpt}: ${a.connected ? t.connected : t.notConnected}`,
					)
					.join(" · "),
			),
		);
	const actions = h("div", { class: "actions" });
	if (!u.disabled)
		actions.append(
			h(
				"button",
				{ type: "button", onclick: () => makePairing(ui, u) },
				t.userPair,
			),
		);
	actions.append(
		h(
			"button",
			{
				type: "button",
				onclick: async () => {
					try {
						const res = await ui.api<{ user: AdminUser }>(
							`/v1/users/${u.id}/status`,
						);
						replace(res.user);
					} catch (err) {
						ui.flash((err as Error).message);
					}
					renderUsers(ui);
				},
			},
			t.userStatus,
		),
	);
	if (u.id !== me) {
		actions.append(
			h(
				"button",
				{
					type: "button",
					onclick: () => patch(ui, u, { disabled: !u.disabled }),
				},
				u.disabled ? t.userEnable : t.userDisable,
			),
			h(
				"button",
				{
					type: "button",
					class: "danger-inline",
					onclick: async () => {
						const typed = prompt(`${t.userDeleteConfirm} ${u.name}`);
						if (typed === null) return;
						try {
							await ui.api(
								`/v1/users/${u.id}`,
								send("DELETE", { confirm: typed.trim() }),
							);
							users = users.filter((x) => x.id !== u.id);
							if (pairing?.userId === u.id) pairing = null;
							ui.flash(t.userDeleted);
						} catch (err) {
							ui.flash((err as Error).message);
						}
						renderUsers(ui);
					},
				},
				t.userDelete,
			),
		);
	}
	row.append(actions);
	if (pairing?.userId === u.id) row.append(pairingBox(ui, pairing.p));
	row.append(limitsForm(ui, u));
	return row;
}

function createForm(ui: Ui): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const name = h("input", {
		id: "user-name",
		name: "name",
		required: true,
		maxlength: "32",
		autocomplete: "off",
	});
	const admin = h("input", { id: "user-admin", type: "checkbox" });
	return h(
		"form",
		{
			class: "custom-app",
			onsubmit: async (e) => {
				e.preventDefault();
				try {
					const res = await ui.api<{ user: AdminUser }>(
						"/v1/users",
						send("POST", { name: name.value.trim(), isAdmin: admin.checked }),
					);
					users = [...users, res.user];
					// Straight on to their pairing code.
					await makePairing(ui, res.user);
				} catch (err) {
					ui.flash((err as Error).message);
				}
			},
		},
		h("label", { for: "user-name" }, t.userName),
		name,
		h("label", { for: "user-admin" }, admin, ` ${t.userAdmin}`),
		h("button", { type: "submit", class: "primary" }, t.userCreate),
	);
}

export function renderUsers(ui: Ui): void {
	const box = document.querySelector("#users");
	if (!box) return;
	const { h } = ui;
	const t = ui.t();
	box.replaceChildren(h("p", { class: "muted" }, t.usersHelp));
	if (error) {
		box.append(h("p", { class: "warn" }, error));
		return;
	}
	if (invites) box.append(invitesSection(ui, invites));
	box.append(h("h3", {}, t.users));
	for (const u of users) box.append(userRow(ui, u));
	box.append(createForm(ui));
}
