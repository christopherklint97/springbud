// The setup guide: shown after the first sign-in until it is finished, and again from Settings.
// Six steps, each skippable: name and language, Claude, Codex, connected apps, notifications, and
// the Home Screen with a first test note. The step is kept on the server, so it resumes on any
// device (a Home Screen web app has its own storage on iPhone).
import {
	loadAgents,
	renderAgents,
	setAgentFilter,
	type Ui,
} from "./connections.ts";
import type { Lang } from "./i18n.ts";

export type Onboarding = { step: number; steps: number; done: boolean };
type Profile = {
	name: string;
	language: string | null;
	ntfyUrl: string | null;
	onboarding: Onboarding;
};

export type GuideOptions = {
	/** The user's name, language and push topic as the app knows them. */
	me: () => { name: string; lang: Lang; ntfyUrl: string | null };
	/** Switches the interface language (and redraws). */
	setLang: (lang: Lang) => void;
	/** Saves what the server answered (name, push topic, guide state). */
	saved: (p: Profile) => void;
	/** The record button, its status line and the current note (from the main screen). */
	recorder: () => HTMLElement;
	/** Leaves the guide for the main screen with Connections open. */
	openConnections: () => void;
	/** Leaves the guide (finished or later). */
	close: () => void;
	rerender: () => void;
};

let step = 0;
let error = "";

export function guideStep(n: number): void {
	step = Math.max(0, Math.min(5, n));
	error = "";
}

function patch(ui: Ui, body: Record<string, unknown>): Promise<Profile> {
	return ui.api<Profile>("/v1/me", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** A random ntfy topic: long enough that nobody guesses it on ntfy.sh. */
function randomTopic(): string {
	const a = "abcdefghijkmnpqrstuvwxyz23456789";
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	return `springbud-${Array.from(bytes, (b) => a[b % a.length]).join("")}`;
}

function standalone(): boolean {
	return (
		(navigator as { standalone?: boolean }).standalone === true ||
		matchMedia("(display-mode: standalone)").matches
	);
}

async function go(
	ui: Ui,
	o: GuideOptions,
	to: number,
	extra: Record<string, unknown> = {},
): Promise<void> {
	try {
		const done = to >= 6;
		o.saved(
			await patch(ui, {
				...extra,
				...(done
					? { onboardingDone: true, onboardingStep: 0 }
					: { onboardingStep: to }),
			}),
		);
		if (done) {
			setAgentFilter(null);
			step = 0;
			o.close();
			return;
		}
		guideStep(to);
	} catch (err) {
		error = (err as Error).message;
	}
	o.rerender();
	window.scrollTo(0, 0);
}

function nameStep(ui: Ui, o: GuideOptions): HTMLElement[] {
	const { h } = ui;
	const t = ui.t();
	const me = o.me();
	const name = h("input", {
		id: "guide-name",
		maxlength: "32",
		autocomplete: "given-name",
		value: me.name,
		required: true,
	});
	const lang = (l: Lang, label: string) =>
		h(
			"label",
			{ class: "choice" },
			h("input", {
				type: "radio",
				name: "guide-lang",
				value: l,
				checked: me.lang === l,
				onchange: () => o.setLang(l),
			}),
			` ${label}`,
		);
	return [
		h("p", { class: "muted" }, t.guideNameHelp),
		h("label", { for: "guide-name" }, t.guideName),
		name,
		h(
			"fieldset",
			{},
			h("legend", {}, t.guideLanguage),
			lang("sv", "Svenska"),
			lang("en", "English"),
		),
		footer(ui, o, {
			next: () =>
				go(ui, o, 1, { name: name.value.trim(), language: o.me().lang }),
			skip: false,
		}),
	];
}

function agentStep(
	ui: Ui,
	o: GuideOptions,
	provider: "claude" | "codex",
): HTMLElement[] {
	const { h } = ui;
	const t = ui.t();
	setAgentFilter(provider);
	const box = h("div", { id: "agents" });
	queueMicrotask(() => {
		renderAgents(ui);
		void loadAgents(ui);
	});
	return [
		...(provider === "claude"
			? [
					h("p", {}, t.guideClaudeHelp),
					h("p", { class: "muted" }, t.guideClaudeHow),
				]
			: [
					h("p", {}, t.guideCodexHelp),
					h("p", { class: "warn" }, t.guideCodexDevice),
				]),
		box,
		footer(ui, o, { next: () => go(ui, o, step + 1), skip: true }),
	];
}

function appsStep(ui: Ui, o: GuideOptions): HTMLElement[] {
	const { h } = ui;
	const t = ui.t();
	return [
		h("p", {}, t.guideAppsHelp),
		h(
			"button",
			{
				type: "button",
				id: "guide-open-connections",
				onclick: async () => {
					await go(ui, o, 4);
					o.openConnections();
				},
			},
			t.guideOpenConnections,
		),
		h("p", { class: "muted" }, t.guideAppsLater),
		footer(ui, o, { next: () => go(ui, o, 4), skip: true }),
	];
}

function notifyStep(ui: Ui, o: GuideOptions): HTMLElement[] {
	const { h } = ui;
	const t = ui.t();
	const current = o.me().ntfyUrl;
	const input = h("input", {
		id: "guide-ntfy",
		type: "text",
		inputmode: "url",
		autocomplete: "off",
		spellcheck: "false",
		maxlength: "300",
		value: current ?? randomTopic(),
	});
	const status = h("p", { class: "muted", "aria-live": "polite" });
	const save = async (): Promise<boolean> => {
		try {
			o.saved(await patch(ui, { ntfyUrl: input.value.trim() || null }));
			return true;
		} catch (err) {
			status.textContent = (err as Error).message;
			return false;
		}
	};
	return [
		h("p", {}, t.guideNotifyHelp),
		h(
			"ol",
			{ class: "steps" },
			h("li", {}, t.guideNotify1),
			h("li", {}, t.guideNotify2),
			h("li", {}, t.guideNotify3),
		),
		h("label", { for: "guide-ntfy" }, t.ntfyLabel),
		input,
		h(
			"button",
			{
				type: "button",
				id: "guide-ntfy-test",
				onclick: async () => {
					if (!(await save())) return;
					status.textContent = t.guideNotifySending;
					try {
						await ui.api("/v1/me/notify-test", { method: "POST" });
						status.textContent = t.guideNotifySent;
					} catch (err) {
						status.textContent = (err as Error).message;
					}
				},
			},
			t.guideNotifyTest,
		),
		status,
		footer(ui, o, {
			next: async () => {
				if (await save()) await go(ui, o, 5);
			},
			skip: true,
		}),
	];
}

function homeStep(ui: Ui, o: GuideOptions): HTMLElement[] {
	const { h } = ui;
	const t = ui.t();
	return [
		standalone()
			? h("p", { class: "ok" }, t.guideHomeDone)
			: h(
					"div",
					{},
					h("p", {}, t.guideHomeHelp),
					h(
						"ol",
						{ class: "steps" },
						h("li", {}, t.guideHome1),
						h("li", {}, t.guideHome2),
						h("li", {}, t.guideHome3),
					),
					h("p", { class: "muted" }, t.guideHomeSignIn),
				),
		h("h3", {}, t.guideTestTitle),
		h("p", { class: "muted" }, t.guideTestHelp),
		o.recorder(),
		footer(ui, o, { next: () => go(ui, o, 6), skip: true, last: true }),
	];
}

function footer(
	ui: Ui,
	o: GuideOptions,
	f: { next: () => void; skip: boolean; last?: boolean },
): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	return h(
		"div",
		{ class: "guide-nav" },
		step > 0
			? h(
					"button",
					{
						type: "button",
						id: "guide-back",
						onclick: () => go(ui, o, step - 1),
					},
					t.guideBack,
				)
			: null,
		f.skip
			? h(
					"button",
					{
						type: "button",
						id: "guide-skip",
						onclick: () => go(ui, o, step + 1),
					},
					t.guideSkip,
				)
			: null,
		h(
			"button",
			{ type: "button", class: "primary", id: "guide-next", onclick: f.next },
			f.last ? t.guideFinish : t.guideNext,
		),
	);
}

export function guideView(ui: Ui, o: GuideOptions): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const titles = [
		t.guideStepName,
		t.guideStepClaude,
		t.guideStepCodex,
		t.guideStepApps,
		t.guideStepNotify,
		t.guideStepHome,
	];
	const body =
		step === 0
			? nameStep(ui, o)
			: step === 1
				? agentStep(ui, o, "claude")
				: step === 2
					? agentStep(ui, o, "codex")
					: step === 3
						? appsStep(ui, o)
						: step === 4
							? notifyStep(ui, o)
							: homeStep(ui, o);
	if (step !== 1 && step !== 2) setAgentFilter(null);
	return h(
		"section",
		{ class: "card guide", id: "guide", "aria-labelledby": "guide-title" },
		h(
			"p",
			{ class: "muted", id: "guide-progress" },
			`${t.guideStep} ${step + 1} / 6`,
		),
		h(
			"ol",
			{ class: "dots", "aria-hidden": "true" },
			...titles.map((_, i) =>
				h("li", { class: i === step ? "on" : i < step ? "past" : "" }),
			),
		),
		h("h2", { id: "guide-title" }, titles[step] as string),
		...body,
		h("p", { class: "error", role: "alert" }, error),
		h(
			"button",
			{
				type: "button",
				class: "link",
				id: "guide-later",
				onclick: () => {
					setAgentFilter(null);
					o.close();
				},
			},
			t.guideLater,
		),
	);
}
