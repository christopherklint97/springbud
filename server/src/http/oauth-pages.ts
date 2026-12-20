// The small server-rendered pages of an app sign-in that finishes outside the web UI: the
// confirmation (when the callback arrives without the starting browser's cookie), done, and
// errors. Swedish or English from Accept-Language; no script, a strict CSP of their own.
import type { FlowFailure } from "../apps/gateway.ts";

export type PageLang = "sv" | "en";

/** The first of sv/en the browser prefers (by q-value); English otherwise. */
export function pageLang(acceptLanguage: string | null): PageLang {
	const prefs = (acceptLanguage ?? "")
		.split(",")
		.map((part, i) => {
			const [tag = "", ...params] = part.trim().toLowerCase().split(";");
			const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
			return { tag: tag.split("-")[0] ?? "", q: q ? Number(q.slice(2)) : 1, i };
		})
		.filter((p) => p.tag && !Number.isNaN(p.q) && p.q > 0)
		.sort((a, b) => b.q - a.q || a.i - b.i);
	for (const p of prefs) if (p.tag === "sv" || p.tag === "en") return p.tag;
	return "en";
}

const en = {
	title: "Springbud",
	confirmTitle: (app: string) => `Connect ${app} to Springbud?`,
	confirmBody: (app: string, user: string, device: string) =>
		`You signed in to ${app}. It will be connected for the Springbud user ${user} (started on ${device}).`,
	confirmCheck: "Check that Springbud shows this code:",
	confirmWarn:
		"If it does not, or you did not start this sign-in yourself, cancel: someone may be trying to get access to your account.",
	connect: "Connect",
	cancel: "Cancel",
	doneTitle: "Done — return to Springbud",
	doneBody: (app: string) => `${app} is connected. You can close this page.`,
	failTitle: "The app was not connected",
	back: "Return to Springbud and start again if you want to connect it.",
	reasons: {
		unknown: "This sign-in link is not valid.",
		used: "This sign-in link has already been used.",
		expired: "This sign-in link has expired.",
		browser: "Finish the sign-in in the browser that started it.",
		device:
			"The device that started this sign-in is no longer paired, or its user is disabled.",
		denied: "The sign-in was not completed.",
		cancelled: "Cancelled. Nothing was connected.",
		token: "This confirmation is not valid.",
		exchange: "The app did not accept the sign-in.",
	} satisfies Record<FlowFailure, string>,
};

const sv: typeof en = {
	title: "Springbud",
	confirmTitle: (app) => `Koppla ${app} till Springbud?`,
	confirmBody: (app, user, device) =>
		`Du loggade in i ${app}. Appen kopplas till Springbud-användaren ${user} (startat på ${device}).`,
	confirmCheck: "Kontrollera att Springbud visar den här koden:",
	confirmWarn:
		"Om den inte gör det, eller om du inte själv startade inloggningen, avbryt: någon kan försöka komma åt ditt konto.",
	connect: "Koppla",
	cancel: "Avbryt",
	doneTitle: "Klart — gå tillbaka till Springbud",
	doneBody: (app) => `${app} är kopplad. Du kan stänga den här sidan.`,
	failTitle: "Appen kopplades inte",
	back: "Gå tillbaka till Springbud och börja om om du vill koppla den.",
	reasons: {
		unknown: "Inloggningslänken är inte giltig.",
		used: "Inloggningslänken har redan använts.",
		expired: "Inloggningslänken har gått ut.",
		browser: "Slutför inloggningen i webbläsaren där du startade den.",
		device:
			"Enheten som startade inloggningen är inte längre parkopplad, eller så är användaren avstängd.",
		denied: "Inloggningen slutfördes inte.",
		cancelled: "Avbrutet. Ingenting kopplades.",
		token: "Bekräftelsen är inte giltig.",
		exchange: "Appen godtog inte inloggningen.",
	},
};

const STRINGS: Record<PageLang, typeof en> = { en, sv };

export function escapeHtml(text: string): string {
	return text.replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			] as string,
	);
}

/** The pages' only stylesheet, served at /oauth/page.css. */
export const PAGE_CSS = `:root{color-scheme:light dark;--bg:#f4f1e8;--fg:#1d2a1f;--muted:#5b665c;--card:#fffdf7;--line:#d9d4c4;--accent:#2f6b3a;--warn:#8a5a00}
@media (prefers-color-scheme:dark){:root{--bg:#121712;--fg:#e8ede6;--muted:#a2ad9f;--card:#1b221b;--line:#334033;--accent:#7cc68a;--warn:#f0c060}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:32rem;margin:0 auto;padding:2rem 1.25rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1.25rem}
h1{font-size:1.25rem;margin:0 0 .75rem}
.code{font:700 1.75rem/1.2 ui-monospace,monospace;letter-spacing:.2em;margin:.5rem 0 1rem}
.muted{color:var(--muted)}.warn{color:var(--warn)}
form{display:flex;gap:.75rem;margin-top:1.25rem}
button{font:inherit;padding:.65rem 1.1rem;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--fg)}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--bg);font-weight:600}
`;

/** The pages' CSP: no script; the form may post here and, for native sign-ins, reach the app. */
export function pageCsp(formTargets: string[] | null = null): string {
	return [
		"default-src 'none'",
		"style-src 'self'",
		"img-src 'self'",
		"base-uri 'none'",
		`form-action ${formTargets ? ["'self'", ...formTargets].join(" ") : "'none'"}`,
		"frame-ancestors 'none'",
	].join("; ");
}

function page(
	lang: PageLang,
	title: string,
	body: string,
	status: number,
	csp: string,
): Response {
	const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Springbud</title>
<link rel="stylesheet" href="/oauth/page.css">
</head>
<body><main><div class="card">
<h1>${escapeHtml(title)}</h1>
${body}
</div></main></body>
</html>
`;
	return new Response(html, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": csp,
		},
	});
}

export function confirmPage(
	lang: PageLang,
	p: {
		flowId: string;
		token: string;
		appName: string;
		userName: string;
		deviceName: string;
		matchCode: string;
		/** CSP sources the form's answer may redirect to (the native app's return URL). */
		formTargets: string[];
	},
): Response {
	const t = STRINGS[lang];
	const body = `<p>${escapeHtml(t.confirmBody(p.appName, p.userName, p.deviceName))}</p>
<p>${escapeHtml(t.confirmCheck)}</p>
<p class="code">${escapeHtml(p.matchCode)}</p>
<p class="warn">${escapeHtml(t.confirmWarn)}</p>
<form method="post" action="/oauth/confirm">
<input type="hidden" name="flow" value="${escapeHtml(p.flowId)}">
<input type="hidden" name="token" value="${escapeHtml(p.token)}">
<button type="submit" name="action" value="connect" class="primary">${escapeHtml(t.connect)}</button>
<button type="submit" name="action" value="cancel">${escapeHtml(t.cancel)}</button>
</form>`;
	return page(
		lang,
		t.confirmTitle(p.appName),
		body,
		200,
		pageCsp(p.formTargets),
	);
}

export function donePage(lang: PageLang, appName: string): Response {
	const t = STRINGS[lang];
	return page(
		lang,
		t.doneTitle,
		`<p>${escapeHtml(t.doneBody(appName))}</p>`,
		200,
		pageCsp(),
	);
}

const FAIL_STATUS: Record<FlowFailure, number> = {
	unknown: 400,
	used: 410,
	expired: 410,
	browser: 403,
	device: 403,
	denied: 200,
	cancelled: 200,
	token: 403,
	exchange: 502,
};

export function failPage(lang: PageLang, reason: FlowFailure): Response {
	const t = STRINGS[lang];
	return page(
		lang,
		reason === "cancelled" ? t.reasons.cancelled : t.failTitle,
		`<p>${escapeHtml(t.reasons[reason])}</p><p class="muted">${escapeHtml(t.back)}</p>`,
		FAIL_STATUS[reason],
		pageCsp(),
	);
}
