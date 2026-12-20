// The first screen on a browser without a device token: sign in with an emailed code (invite
// only), or pair with a code from an admin. The server answers every address the same way, so
// this screen does too: whether it is invited, registered or not shows only by a code arriving.
import type { Ui } from "./connections.ts";

type Mode = "email" | "code" | "pair";

const EMAIL_KEY = "springbud.signinEmail";
let mode: Mode | null = null;
let email = sessionStorage.getItem(EMAIL_KEY) ?? "";
let emailEnabled: boolean | null = null;
let message = "";
let error = "";

export type SignInOptions = {
	lang: () => "sv" | "en";
	deviceName: () => string;
	/** The pairing form (from app.ts). */
	pairView: () => HTMLElement;
	onToken: (token: string) => void;
	rerender: () => void;
};

/** Asks the server whether it sends codes (once per page load). */
async function loadConfig(ui: Ui, o: SignInOptions): Promise<void> {
	try {
		emailEnabled = (await ui.api<{ email: boolean }>("/v1/signin")).email;
	} catch {
		emailEnabled = false;
	}
	o.rerender();
}

function post(body: unknown): RequestInit {
	return {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

async function requestCode(ui: Ui, o: SignInOptions): Promise<void> {
	const t = ui.t();
	error = "";
	message = t.signinSending;
	o.rerender();
	try {
		await ui.api("/v1/signin/email", post({ email, lang: o.lang() }));
		sessionStorage.setItem(EMAIL_KEY, email);
		mode = "code";
		message = t.signinSent;
	} catch (err) {
		message = "";
		error = (err as Error).message;
	}
	o.rerender();
}

function emailForm(ui: Ui, o: SignInOptions): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const input = h("input", {
		id: "signin-email",
		name: "email",
		type: "email",
		autocomplete: "email",
		inputmode: "email",
		autocapitalize: "off",
		spellcheck: "false",
		required: true,
		maxlength: "254",
		value: email,
		placeholder: "name@example.com",
	});
	return h(
		"form",
		{
			class: "card",
			id: "signin",
			onsubmit: (e) => {
				e.preventDefault();
				email = input.value.trim();
				if (email) void requestCode(ui, o);
			},
		},
		h("h2", {}, t.signinTitle),
		h("p", { class: "muted" }, t.signinHelp),
		h("label", { for: "signin-email" }, t.emailLabel),
		input,
		h("button", { class: "primary", type: "submit" }, t.signinContinue),
		h("p", { class: "muted", role: "status", "aria-live": "polite" }, message),
		h("p", { class: "error", role: "alert" }, error),
	);
}

function codeForm(ui: Ui, o: SignInOptions): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	const input = h("input", {
		id: "signin-code",
		name: "code",
		autocomplete: "one-time-code",
		inputmode: "numeric",
		pattern: "[0-9]{6}",
		maxlength: "6",
		required: true,
		placeholder: "123456",
	});
	const form = h(
		"form",
		{
			class: "card",
			id: "signin",
			onsubmit: async (e) => {
				e.preventDefault();
				error = "";
				message = t.signinWorking;
				o.rerender();
				try {
					const res = await ui.api<{ token: string }>(
						"/v1/signin/verify",
						post({
							email,
							code: input.value.replace(/\s/g, ""),
							name: o.deviceName(),
						}),
					);
					sessionStorage.removeItem(EMAIL_KEY);
					mode = null;
					message = "";
					o.onToken(res.token);
				} catch (err) {
					message = t.signinSent;
					error =
						(err as { status?: number }).status === 429
							? (err as Error).message
							: t.signinFailed;
					o.rerender();
				}
			},
		},
		h("h2", {}, t.signinTitle),
		h("p", { class: "muted" }, email),
		h("p", { role: "status", "aria-live": "polite" }, message),
		h("label", { for: "signin-code" }, t.signinCode),
		input,
		h("button", { class: "primary", type: "submit" }, t.signinButton),
		h("p", { class: "error", role: "alert" }, error),
		h(
			"div",
			{ class: "actions" },
			h(
				"button",
				{ type: "button", onclick: () => requestCode(ui, o) },
				t.signinResend,
			),
			h(
				"button",
				{
					type: "button",
					onclick: () => {
						mode = "email";
						message = "";
						error = "";
						o.rerender();
					},
				},
				t.signinOtherEmail,
			),
		),
	);
	queueMicrotask(() => input.focus());
	return form;
}

/** The screen for a browser that has no device token yet. */
export function signInView(ui: Ui, o: SignInOptions): HTMLElement {
	const { h } = ui;
	const t = ui.t();
	// A pairing link (/pair#code=…) goes straight to the pairing form.
	if (mode === null)
		mode =
			location.pathname === "/pair" || location.hash.includes("code=")
				? "pair"
				: email
					? "code"
					: "email";
	if (emailEnabled === null) void loadConfig(ui, o);
	const showEmail = emailEnabled !== false && mode !== "pair";
	if (!showEmail)
		return h(
			"div",
			{},
			o.pairView(),
			emailEnabled
				? h(
						"button",
						{
							type: "button",
							class: "link",
							id: "use-email",
							onclick: () => {
								mode = "email";
								o.rerender();
							},
						},
						t.signinWithEmail,
					)
				: null,
		);
	return h(
		"div",
		{},
		mode === "code" ? codeForm(ui, o) : emailForm(ui, o),
		h(
			"button",
			{
				type: "button",
				class: "link",
				id: "have-pairing-code",
				onclick: () => {
					mode = "pair";
					o.rerender();
				},
			},
			t.signinPairing,
		),
	);
}
