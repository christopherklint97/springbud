import { loadApps, oauthResult, pendingFlow, renderApps } from "./apps.ts";
import { loadAgents, renderAgents, type Ui } from "./connections.ts";
import { type Lang, STRINGS, type Strings } from "./i18n.ts";
import { guideStep, guideView, type Onboarding } from "./onboarding.ts";
import {
	type Recording,
	recorderSupported,
	VoiceRecorder,
} from "./recorder.ts";
import { signInView } from "./signin.ts";
import { loadUsers, renderUsers } from "./users.ts";

type Note = {
	id: string;
	status: string;
	createdAt: string;
	updatedAt: string;
	transcript: string | null;
	target: string | null;
	instruction: string | null;
	risk: string | null;
	approvalReason: string | null;
	summary: string | null;
	result: string | null;
	error: string | null;
	actions:
		| { app: string; tool: string; args: Record<string, unknown> }[]
		| null;
};
type Target = {
	id: string;
	kind: string;
	description: string;
	mode: string;
	enabled: boolean;
};
type Me = { id: number; name: string; isAdmin: boolean };

const TOKEN_KEY = "springbud.token";
const LANG_KEY = "springbud.lang";
const NOTE_LANG_KEY = "springbud.noteLang";
const TARGET_KEY = "springbud.target";
/** The setup guide was put off in this tab ("Later"): show a reminder instead. */
const GUIDE_LATER_KEY = "springbud.guideLater";

const state = {
	token: localStorage.getItem(TOKEN_KEY),
	lang: (localStorage.getItem(LANG_KEY) ??
		(navigator.language.toLowerCase().startsWith("sv") ? "sv" : "en")) as Lang,
	notes: new Map<string, Note>(),
	targets: [] as Target[],
	currentId: null as string | null,
	lastSync: 0,
	connected: false,
	isAdmin: false,
	me: null as Me | null,
	ntfyUrl: null as string | null,
	/** The user's own sign-in address, and whether the server sends codes. */
	email: null as string | null,
	emailSignIn: false,
	/** The setup guide's state on the server, and whether it is on screen. */
	onboarding: null as Onboarding | null,
	guide: false,
	openConnections: false,
	openUsers: false,
};
let t: Strings = STRINGS[state.lang];
const recorder = new VoiceRecorder();

// --- tiny DOM helpers (textContent only: server data never becomes HTML) ---------------------
function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Record<string, string | boolean | ((e: Event) => void)> = {},
	...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (typeof v === "function")
			el.addEventListener(k.slice(2).toLowerCase(), v);
		else if (typeof v === "boolean") {
			if (v) el.setAttribute(k, "");
		} else el.setAttribute(k, v);
	}
	for (const c of children) if (c !== null && c !== false) el.append(c);
	return el;
}
const $ = (sel: string) => document.querySelector(sel) as HTMLElement;

// --- API ----------------------------------------------------------------------------------
async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
	const headers = new Headers(init.headers);
	if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
	const res = await fetch(path, { ...init, headers });
	if (res.status === 401) {
		forgetToken();
		throw new Error("unauthorized");
	}
	const body = await res.json().catch(() => ({}));
	if (!res.ok)
		throw Object.assign(new Error(body.message ?? `HTTP ${res.status}`), {
			status: res.status,
		});
	return body as T;
}

function forgetToken(): void {
	localStorage.removeItem(TOKEN_KEY);
	state.token = null;
	render();
}

// --- live updates: SSE over fetch (EventSource cannot send the Authorization header) --------
let streamAbort: AbortController | null = null;
async function connect(): Promise<void> {
	streamAbort?.abort();
	if (!state.token) return;
	const abort = new AbortController();
	streamAbort = abort;
	let delay = 1000;
	while (!abort.signal.aborted && state.token) {
		try {
			const res = await fetch("/v1/events", {
				headers: { Authorization: `Bearer ${state.token}` },
				signal: abort.signal,
			});
			if (res.status === 401) return forgetToken();
			if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
			setConnected(true);
			delay = 1000;
			await sync();
			const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
			let buf = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += value;
				let idx = buf.indexOf("\n\n");
				while (idx >= 0) {
					handleEvent(buf.slice(0, idx));
					buf = buf.slice(idx + 2);
					idx = buf.indexOf("\n\n");
				}
			}
		} catch {
			if (abort.signal.aborted) return;
		}
		setConnected(false);
		await new Promise((r) => setTimeout(r, delay));
		delay = Math.min(delay * 2, 30_000);
	}
}

function handleEvent(block: string): void {
	let event = "message";
	let data = "";
	for (const line of block.split("\n")) {
		if (line.startsWith("event:")) event = line.slice(6).trim();
		else if (line.startsWith("data:")) data += line.slice(5).trim();
	}
	if (event === "note" && data) {
		try {
			upsert(JSON.parse(data) as Note);
		} catch {}
	}
}

function setConnected(on: boolean): void {
	state.connected = on;
	$("#offline")?.toggleAttribute("hidden", on);
}

async function sync(): Promise<void> {
	const res = await api<{ notes: Note[]; now: string }>(
		`/v1/notes?since=${state.lastSync}&limit=50`,
	);
	for (const n of res.notes.reverse()) upsert(n, false);
	state.lastSync = Date.parse(res.now) - 5000;
	renderHistory();
	renderCurrent();
}

function upsert(note: Note, draw = true): void {
	state.notes.set(note.id, note);
	if (draw) {
		renderHistory();
		renderCurrent();
	}
}

const ui: Ui = { t: () => t, h, api, flash };

// --- recording ----------------------------------------------------------------------------
async function onRecordTap(): Promise<void> {
	if (recorder.recording) {
		recorder.stop();
		return;
	}
	if (!recorderSupported()) return flash(t.noRecorder);
	let rec: Recording;
	try {
		setRecording(true);
		rec = await recorder.start({
			onLevel: (l) => $("#level").style.setProperty("--level", String(l)),
		});
	} catch {
		setRecording(false);
		return flash(t.micDenied);
	} finally {
		$("#level")?.style.setProperty("--level", "0");
	}
	setRecording(false);
	if (!rec.heardSpeech || rec.blob.size < 1000) return flash(t.noSpeech);
	await upload(rec);
}

async function upload(rec: Recording): Promise<void> {
	const key = crypto.randomUUID();
	const ext = rec.mime.includes("mp4")
		? "m4a"
		: rec.mime.includes("ogg")
			? "ogg"
			: "webm";
	flash(t.sending);
	for (let attempt = 1; attempt <= 4; attempt++) {
		const form = new FormData();
		form.append("audio", rec.blob, `note.${ext}`);
		form.append("durationMs", String(rec.durationMs));
		const noteLang = localStorage.getItem(NOTE_LANG_KEY);
		if (noteLang) form.append("language", noteLang);
		const target = localStorage.getItem(TARGET_KEY);
		if (target) form.append("target", target);
		try {
			const note = await api<Note>("/v1/notes", {
				method: "POST",
				body: form,
				headers: { "Idempotency-Key": key },
			});
			state.currentId = note.id;
			upsert(note);
			flash(t.sent);
			navigator.vibrate?.(30);
			return;
		} catch (err) {
			const status = (err as { status?: number }).status;
			if (status && status < 500 && status !== 429)
				return flash((err as Error).message);
			flash(t.uploadFailed);
			await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
		}
	}
	flash(t.uploadGaveUp);
}

function setRecording(on: boolean): void {
	const btn = $("#record");
	btn.setAttribute("aria-pressed", String(on));
	btn.classList.toggle("on", on);
	$("#record-label").textContent = on ? t.recording : t.record;
}

let flashTimer = 0;
function flash(text: string): void {
	const el = $("#flash");
	el.textContent = text;
	clearTimeout(flashTimer);
	flashTimer = window.setTimeout(() => {
		el.textContent = "";
	}, 4000);
}

async function act(
	id: string,
	action: "approve" | "reject" | "retry",
): Promise<void> {
	try {
		upsert(await api<Note>(`/v1/notes/${id}/${action}`, { method: "POST" }));
	} catch (err) {
		flash((err as Error).message);
	}
}

// --- rendering ----------------------------------------------------------------------------
function statusChip(n: Note): HTMLElement {
	return h(
		"span",
		{ class: `chip s-${n.status}` },
		t.status[n.status] ?? n.status,
	);
}

function noteDetail(n: Note): HTMLElement {
	const rows: [string, string | null][] = [
		[t.transcript, n.transcript],
		[t.handledBy, n.target === "router" ? t.router : n.target],
		[t.instruction, n.status === "needs_approval" ? n.instruction : null],
		[t.result, n.result],
		[t.error, n.error],
	];
	const dl = h("dl");
	for (const [k, v] of rows) if (v) dl.append(h("dt", {}, k), h("dd", {}, v));
	const box = h("div", { class: "detail" }, dl);
	if (n.status === "needs_approval") {
		if (n.actions?.length)
			box.append(
				h("p", {}, t.approveRuns),
				h(
					"ul",
					{ class: "actions-list" },
					...n.actions.map((a) =>
						h(
							"li",
							{},
							h("strong", {}, `${a.app} · ${a.tool}`),
							h("pre", {}, JSON.stringify(a.args, null, 2)),
						),
					),
				),
			);
		box.append(
			h("p", { class: "warn" }, n.approvalReason ?? t.needsApprovalHelp),
			h(
				"div",
				{ class: "actions" },
				h(
					"button",
					{
						class: "primary",
						type: "button",
						onclick: () => act(n.id, "approve"),
					},
					t.approve,
				),
				h(
					"button",
					{ type: "button", onclick: () => act(n.id, "reject") },
					t.reject,
				),
			),
		);
	}
	if (n.status === "failed") {
		box.append(
			h(
				"div",
				{ class: "actions" },
				h(
					"button",
					{ type: "button", onclick: () => act(n.id, "retry") },
					t.retry,
				),
			),
		);
	}
	return box;
}

function renderCurrent(): void {
	const el = $("#current");
	if (!el) return;
	const n = state.currentId ? state.notes.get(state.currentId) : null;
	el.replaceChildren();
	if (!n) return;
	el.append(
		h(
			"div",
			{ class: "current-head" },
			statusChip(n),
			h("span", { class: "summary" }, n.summary ?? ""),
		),
		noteDetail(n),
	);
}

function renderHistory(): void {
	const list = $("#history-list");
	if (!list) return;
	const notes = [...state.notes.values()].sort((a, b) =>
		b.createdAt.localeCompare(a.createdAt),
	);
	list.replaceChildren();
	if (!notes.length) list.append(h("li", { class: "muted" }, t.empty));
	const fmt = new Intl.DateTimeFormat(state.lang === "sv" ? "sv-SE" : "en-GB", {
		dateStyle: "short",
		timeStyle: "short",
	});
	for (const n of notes) {
		const summary = h(
			"summary",
			{},
			statusChip(n),
			h("span", { class: "time" }, fmt.format(new Date(n.createdAt))),
			h("span", { class: "text" }, n.summary ?? n.transcript ?? "…"),
		);
		list.append(
			h(
				"li",
				{},
				h(
					"details",
					{ open: n.status === "needs_approval" },
					summary,
					noteDetail(n),
				),
			),
		);
	}
}

function modeLabel(mode: string): string {
	return (
		{
			new: t.modeNew,
			single: t.modeSingle,
			recent: t.modeRecent,
			daily: t.modeDaily,
		}[mode] ?? mode
	);
}

/** The user's own push notifications: an ntfy topic name or URL. */
function notificationsView(): HTMLElement {
	const input = h("input", {
		id: "ntfy-url",
		type: "text",
		inputmode: "url",
		autocomplete: "off",
		spellcheck: "false",
		maxlength: "300",
		placeholder: t.ntfyPlaceholder,
		value: state.ntfyUrl ?? "",
	});
	const status = h("p", { class: "muted", "aria-live": "polite" });
	const save = async () => {
		try {
			const res = await api<{ ntfyUrl: string | null }>("/v1/me", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ntfyUrl: input.value.trim() || null }),
			});
			state.ntfyUrl = res.ntfyUrl;
			input.value = res.ntfyUrl ?? "";
			status.textContent = res.ntfyUrl ? t.ntfySaved : t.ntfyOff;
		} catch (err) {
			status.textContent = (err as Error).message;
		}
	};
	return h(
		"div",
		{ class: "target", id: "notifications" },
		h("strong", {}, t.ntfyTitle),
		h("p", { class: "muted" }, t.ntfyHelp),
		h("label", {}, t.ntfyLabel, input),
		h("button", { type: "button", onclick: save }, t.save),
		status,
	);
}

/** The user's own sign-in address: confirmed with a code sent to it. */
function emailView(): HTMLElement {
	const box = h("div", { class: "target", id: "email-settings" });
	let pending: string | null = null;
	const draw = (status = "") => {
		const input = h("input", {
			id: "my-email",
			type: "email",
			autocomplete: "email",
			inputmode: "email",
			autocapitalize: "off",
			spellcheck: "false",
			maxlength: "254",
			value: pending ?? state.email ?? "",
		});
		const code = h("input", {
			id: "my-email-code",
			autocomplete: "one-time-code",
			inputmode: "numeric",
			maxlength: "6",
			placeholder: "123456",
		});
		const post = (path: string, body: unknown) =>
			api<{ email?: string | null }>(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		box.replaceChildren(
			h("strong", {}, t.emailTitle),
			h("p", { class: "muted" }, t.emailHelp),
			h(
				"p",
				{ id: "my-email-current" },
				state.email ? `${t.emailCurrent} ${state.email}` : t.emailNone,
			),
			h("label", { for: "my-email" }, t.emailLabel),
			input,
			h(
				"button",
				{
					type: "button",
					id: "my-email-send",
					onclick: async () => {
						pending = input.value.trim();
						try {
							await post("/v1/me/email", { email: pending, lang: state.lang });
							draw(t.emailCodeSent);
						} catch (err) {
							pending = null;
							draw((err as Error).message);
						}
					},
				},
				t.emailSendCode,
			),
			pending
				? h(
						"div",
						{},
						h("label", { for: "my-email-code" }, t.signinCode),
						code,
						h(
							"button",
							{
								type: "button",
								class: "primary",
								id: "my-email-confirm",
								onclick: async () => {
									try {
										const res = await post("/v1/me/email/verify", {
											email: pending,
											code: code.value.trim(),
										});
										state.email = res.email ?? null;
										pending = null;
										draw(t.emailSaved);
									} catch (err) {
										draw((err as Error).message);
									}
								},
							},
							t.emailConfirm,
						),
					)
				: "",
			state.email && !pending
				? h(
						"button",
						{
							type: "button",
							class: "danger-inline",
							onclick: async () => {
								try {
									await api("/v1/me/email", { method: "DELETE" });
									state.email = null;
									draw(t.emailRemoved);
								} catch (err) {
									draw((err as Error).message);
								}
							},
						},
						t.emailRemove,
					)
				: "",
			h("p", { class: "muted", "aria-live": "polite" }, status),
		);
	};
	draw();
	return box;
}

/** A Claude Code target's MCP servers of the user's own, as JSON (loaded when opened). */
function mcpEditor(target: Target): HTMLElement {
	type Mcp = { hasDefault: boolean; override: unknown };
	const id = `mcp-${target.id}`;
	const area = h("textarea", {
		id,
		rows: "8",
		spellcheck: false,
		autocomplete: "off",
		"aria-label": t.mcpServers,
		placeholder:
			'{"mcpServers": {"name": {"type": "http", "url": "https://…"}}}',
	});
	const help = h("p", { class: "muted" }, t.mcpHelp);
	const show = (m: Mcp) => {
		area.value = m.override ? JSON.stringify(m.override, null, 2) : "";
		help.textContent = m.hasDefault
			? `${t.mcpHelp} ${t.mcpHasDefault}`
			: t.mcpHelp;
	};
	const send = async (method: "PUT" | "DELETE") => {
		try {
			const body = method === "PUT" ? area.value.trim() : undefined;
			if (method === "PUT" && !body) return send("DELETE");
			show(
				await api<Mcp>(`/v1/targets/${target.id}/mcp`, {
					method,
					...(body
						? { headers: { "Content-Type": "application/json" }, body }
						: {}),
				}),
			);
			flash(method === "PUT" ? t.saved : t.mcpCleared);
		} catch (err) {
			flash((err as Error).message);
		}
	};
	let loaded = false;
	return h(
		"details",
		{
			class: "mcp",
			ontoggle: async (e) => {
				if (loaded || !(e.target as HTMLDetailsElement).open) return;
				try {
					show(await api<Mcp>(`/v1/targets/${target.id}/mcp`));
					loaded = true;
				} catch (err) {
					flash((err as Error).message);
				}
			},
		},
		h("summary", {}, t.mcpServers),
		help,
		area,
		h("button", { type: "button", onclick: () => send("PUT") }, t.save),
		h("button", { type: "button", onclick: () => send("DELETE") }, t.mcpClear),
	);
}

function renderSettings(): void {
	const box = $("#targets");
	if (!box) return;
	box.replaceChildren();
	for (const target of state.targets) {
		const select = h("select", {
			id: `mode-${target.id}`,
			onchange: async (e) => {
				const mode = (e.target as HTMLSelectElement).value;
				try {
					await api(`/v1/targets/${target.id}/mode`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ mode }),
					});
					target.mode = mode;
				} catch (err) {
					flash((err as Error).message);
				}
			},
		});
		for (const m of ["recent", "new", "single", "daily"]) {
			select.append(
				h("option", { value: m, selected: m === target.mode }, modeLabel(m)),
			);
		}
		const enabled = h("input", {
			id: `enabled-${target.id}`,
			type: "checkbox",
			checked: target.enabled,
			onchange: async (e) => {
				const on = (e.target as HTMLInputElement).checked;
				try {
					await api(`/v1/targets/${target.id}/enabled`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ enabled: on }),
					});
					target.enabled = on;
					renderSettings();
				} catch (err) {
					flash((err as Error).message);
				}
			},
		});
		box.append(
			h(
				"div",
				{ class: "target" },
				h("strong", {}, target.id),
				h("p", { class: "muted" }, target.description),
				h(
					"label",
					{ for: `enabled-${target.id}` },
					enabled,
					` ${t.targetEnabled}`,
				),
				h("label", { for: `mode-${target.id}` }, t.conversation),
				select,
				h(
					"button",
					{
						type: "button",
						onclick: async () => {
							await api(`/v1/targets/${target.id}/reset`, { method: "POST" });
							flash(t.freshDone);
						},
					},
					t.startFresh,
				),
				target.kind === "claude_code" ? mcpEditor(target) : null,
			),
		);
	}
	const targetSelect = $("#target-select") as HTMLSelectElement;
	targetSelect.replaceChildren(h("option", { value: "" }, t.auto));
	const chosen = localStorage.getItem(TARGET_KEY) ?? "";
	for (const target of state.targets.filter((x) => x.enabled)) {
		targetSelect.append(
			h(
				"option",
				{ value: target.id, selected: target.id === chosen },
				target.id,
			),
		);
	}
}

function pairView(): HTMLElement {
	const fromLink =
		new URLSearchParams(location.hash.slice(1)).get("code") ?? "";
	const code = h("input", {
		id: "code",
		name: "code",
		autocomplete: "one-time-code",
		autocapitalize: "characters",
		inputmode: "text",
		required: true,
		value: fromLink,
		placeholder: "XXXX-XXXX",
	});
	const name = h("input", {
		id: "name",
		name: "name",
		value: guessDeviceName(),
		maxlength: "64",
	});
	const err = h("p", { class: "error", role: "alert" });
	const form = h(
		"form",
		{
			class: "card",
			onsubmit: async (e) => {
				e.preventDefault();
				err.textContent = t.pairing;
				try {
					const res = await api<{ token: string }>("/v1/pair", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ code: code.value, name: name.value }),
					});
					localStorage.setItem(TOKEN_KEY, res.token);
					state.token = res.token;
					history.replaceState(null, "", "/");
					void start();
				} catch (e2) {
					err.textContent =
						(e2 as { status?: number }).status === 429
							? (e2 as Error).message
							: t.pairFailed;
				}
			},
		},
		h("h2", {}, t.pairTitle),
		h("p", { class: "muted" }, t.pairHelp),
		h("label", { for: "code" }, t.pairCode),
		code,
		h("label", { for: "name" }, t.deviceName),
		name,
		h("button", { class: "primary", type: "submit" }, t.pairButton),
		err,
	);
	return form;
}

function guessDeviceName(): string {
	const ua = navigator.userAgent;
	if (/iPhone/.test(ua)) return "iPhone (web)";
	if (/iPad/.test(ua)) return "iPad (web)";
	if (/Android/.test(ua)) return "Android (web)";
	return "Browser";
}

/** The record button and its status line (the main screen and the setup guide's test note). */
function recordButton(): HTMLElement[] {
	return [
		h(
			"button",
			{
				id: "record",
				type: "button",
				"aria-pressed": "false",
				"aria-describedby": "flash",
				onclick: () => onRecordTap(),
			},
			h("span", { id: "level", "aria-hidden": "true" }),
			h("span", { id: "record-label" }, t.record),
		),
		h("p", { id: "flash", role: "status", "aria-live": "polite" }),
	];
}

/** A note on the main screen while the setup guide is unfinished. */
function guideReminder(): HTMLElement | null {
	const o = state.onboarding;
	if (!o || o.done) return null;
	return h(
		"div",
		{ class: "card guide-reminder" },
		h(
			"p",
			{},
			`${t.guideReminder} (${t.guideStep} ${o.step + 1} / ${o.steps})`,
		),
		h(
			"button",
			{
				type: "button",
				class: "primary",
				id: "guide-resume",
				onclick: () => openGuide(o.step),
			},
			t.guideResume,
		),
	);
}

function openGuide(step: number): void {
	sessionStorage.removeItem(GUIDE_LATER_KEY);
	guideStep(step);
	state.guide = true;
	render();
	window.scrollTo(0, 0);
}

function closeGuide(): void {
	if (!state.onboarding?.done) sessionStorage.setItem(GUIDE_LATER_KEY, "1");
	state.guide = false;
	render();
	window.scrollTo(0, 0);
}

function setLang(lang: Lang, save = true): void {
	state.lang = lang;
	localStorage.setItem(LANG_KEY, lang);
	render();
	// Signed in: the language is the user's, on every device.
	if (save && state.token)
		void api("/v1/me", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ language: lang }),
		}).catch(() => {});
}

function setupGuide(): HTMLElement {
	return guideView(ui, {
		me: () => ({
			name: state.me?.name ?? "",
			lang: state.lang,
			ntfyUrl: state.ntfyUrl,
		}),
		setLang: (lang) => setLang(lang, false),
		saved: (p) => {
			if (state.me) state.me.name = p.name;
			state.ntfyUrl = p.ntfyUrl;
			state.onboarding = p.onboarding;
		},
		recorder: () =>
			h(
				"div",
				{ class: "recorder" },
				...recordButton(),
				h("section", { id: "current", class: "card", "aria-live": "polite" }),
			),
		openConnections: () => {
			sessionStorage.setItem(GUIDE_LATER_KEY, "1");
			state.guide = false;
			state.openConnections = true;
			render();
			void loadAgents(ui);
			void loadApps(ui);
			document.querySelector("#connections")?.scrollIntoView();
		},
		close: closeGuide,
		rerender: render,
	});
}

function mainView(): HTMLElement {
	const noteLang = h(
		"select",
		{
			id: "note-lang",
			onchange: (e) => {
				const v = (e.target as HTMLSelectElement).value;
				if (v) localStorage.setItem(NOTE_LANG_KEY, v);
				else localStorage.removeItem(NOTE_LANG_KEY);
			},
		},
		h("option", { value: "" }, t.langAuto),
		h(
			"option",
			{ value: "sv", selected: localStorage.getItem(NOTE_LANG_KEY) === "sv" },
			"Svenska",
		),
		h(
			"option",
			{ value: "en", selected: localStorage.getItem(NOTE_LANG_KEY) === "en" },
			"English",
		),
	);
	return h(
		"div",
		{},
		state.me &&
			h(
				"p",
				{ id: "whoami", class: "muted" },
				`${t.signedInAs} ${state.me.name}${state.me.isAdmin ? ` (${t.adminBadge})` : ""}`,
			),
		h(
			"p",
			{ id: "offline", class: "muted", hidden: state.connected },
			t.offline,
		),
		guideReminder(),
		h(
			"section",
			{ class: "recorder" },
			...recordButton(),
			h(
				"div",
				{ class: "row" },
				h(
					"label",
					{},
					t.target,
					h("select", {
						id: "target-select",
						onchange: (e) => {
							const v = (e.target as HTMLSelectElement).value;
							if (v) localStorage.setItem(TARGET_KEY, v);
							else localStorage.removeItem(TARGET_KEY);
						},
					}),
				),
				h("label", {}, t.noteLanguage, noteLang),
			),
		),
		h("section", { id: "current", class: "card", "aria-live": "polite" }),
		h(
			"section",
			{},
			h("h2", {}, t.history),
			h("ul", { id: "history-list", class: "history" }),
		),
		// Everyone's own connections: their own accounts and apps.
		h(
			"details",
			{
				class: "settings",
				id: "connections",
				open: state.openConnections,
				ontoggle: (e) => {
					state.openConnections = (e.target as HTMLDetailsElement).open;
					if (state.openConnections) {
						void loadAgents(ui);
						void loadApps(ui);
					}
				},
			},
			h("summary", {}, t.connections),
			h("div", { id: "agents" }),
			h("div", { id: "apps" }),
		),
		state.isAdmin &&
			h(
				"details",
				{
					class: "settings",
					id: "household",
					open: state.openUsers,
					ontoggle: (e) => {
						state.openUsers = (e.target as HTMLDetailsElement).open;
						if (state.openUsers) void loadUsers(ui, state.me?.id ?? 0);
					},
				},
				h("summary", {}, t.users),
				h("div", { id: "users" }),
			),
		h(
			"details",
			{ class: "settings" },
			h("summary", {}, t.settings),
			h("div", { id: "targets" }),
			notificationsView(),
			state.emailSignIn && emailView(),
			h(
				"div",
				{ class: "target" },
				h("strong", {}, t.guideTitle),
				h("p", { class: "muted" }, t.guideSettingsHelp),
				h(
					"button",
					{ type: "button", id: "open-guide", onclick: () => openGuide(0) },
					t.guideOpen,
				),
			),
			h(
				"button",
				{
					type: "button",
					class: "danger",
					onclick: async () => {
						if (!confirm(t.unpairConfirm)) return;
						try {
							const me = await api<{ device: { id: string } }>("/v1/me");
							await api(`/v1/devices/${me.device.id}`, { method: "DELETE" });
						} catch {}
						forgetToken();
					},
				},
				t.unpair,
			),
		),
	);
}

function render(): void {
	t = STRINGS[state.lang];
	document.documentElement.lang = state.lang;
	$("#tagline").textContent = t.tagline;
	const langBtn = $("#lang");
	langBtn.textContent = state.lang === "sv" ? "English" : "Svenska";
	langBtn.setAttribute("aria-label", t.uiLanguage);
	const main = $("#main");
	if (!state.token) {
		streamAbort?.abort();
		main.replaceChildren(
			signInView(ui, {
				lang: () => state.lang,
				deviceName: guessDeviceName,
				pairView,
				onToken: (token) => {
					localStorage.setItem(TOKEN_KEY, token);
					state.token = token;
					history.replaceState(null, "", "/");
					void start();
				},
				rerender: render,
			}),
		);
		return;
	}
	if (state.guide) {
		main.replaceChildren(setupGuide());
		renderCurrent();
		return;
	}
	main.replaceChildren(mainView());
	renderSettings();
	renderHistory();
	renderCurrent();
	renderAgents(ui);
	renderApps(ui);
	if (state.isAdmin) renderUsers(ui);
}

async function boot(): Promise<void> {
	$("#lang").addEventListener("click", () =>
		setLang(state.lang === "sv" ? "en" : "sv"),
	);
	if (location.hash.includes("code=") && state.token) {
		// A pairing link opened on an already paired browser: keep the current pairing.
		history.replaceState(null, "", "/");
	}
	// From an admin's push about an access request.
	if (location.hash === "#household") state.openUsers = true;
	const focusNote = new URLSearchParams(location.hash.slice(1)).get("note");
	if (focusNote) state.currentId = focusNote;
	await start();
}

/** Back from an app's sign-in: Connections, not the guide, shows how it went. */
function oauthResultPending(): boolean {
	return new URLSearchParams(location.search).has("result") || pendingFlow();
}

async function start(): Promise<void> {
	render();
	if (!state.token) return;
	try {
		const me = await api<{
			user?: Me;
			isAdmin?: boolean;
			ntfyUrl?: string | null;
			email?: string | null;
			emailSignIn?: boolean;
			language?: string | null;
			onboarding?: Onboarding;
		}>("/v1/me");
		state.me = me.user ?? null;
		state.ntfyUrl = me.ntfyUrl ?? null;
		state.email = me.email ?? null;
		state.emailSignIn = me.emailSignIn === true;
		if (
			(me.language === "sv" || me.language === "en") &&
			me.language !== state.lang
		) {
			state.lang = me.language;
			localStorage.setItem(LANG_KEY, state.lang);
		}
		state.onboarding = me.onboarding ?? null;
		if (
			state.onboarding &&
			!state.onboarding.done &&
			sessionStorage.getItem(GUIDE_LATER_KEY) !== "1" &&
			!oauthResultPending()
		) {
			guideStep(state.onboarding.step);
			state.guide = true;
		}
		state.isAdmin = Boolean(me.user?.isAdmin ?? me.isAdmin);
		render();
		if (state.openUsers && state.isAdmin) void loadUsers(ui, state.me?.id ?? 0);
		// Back from an app's sign-in page, or one still running in another window: show the result
		// (or the wait) on the connections screen.
		if (oauthResult(ui) || pendingFlow()) {
			state.openConnections = true;
			render();
			void loadAgents(ui);
			void loadApps(ui);
		}
		state.targets = (await api<{ targets: Target[] }>("/v1/targets")).targets;
		renderSettings();
	} catch {}
	void connect();
}

void boot();
