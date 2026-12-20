// The whole first-use flow in the web recorder, as two people on phones and the owner:
// the owner pairs with a code and invites an address; a stranger asks for access and sees the
// neutral answer (the request lands in Household, and the owner denies it); the invited person
// signs in with the emailed code, goes through the setup guide and records a note that the
// (stub) router answers. Screenshots of each screen go to test-results/screens.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";

const RUN_DIR = join(import.meta.dirname, ".run");
const SCREENS = join(import.meta.dirname, "..", "test-results", "screens");
const INVITED = "invitee@example.com";
const STRANGER = "stranger@example.com";

const PHONE = {
	viewport: { width: 390, height: 844 },
	deviceScaleFactor: 2,
	isMobile: true,
	hasTouch: true,
	locale: "en-GB",
};

async function phone(browser: Browser): Promise<Page> {
	const context = await browser.newContext(PHONE);
	return context.newPage();
}

const shot = (page: Page, name: string) =>
	page.screenshot({ path: join(SCREENS, `${name}.png`), fullPage: true });

/** The newest code mailed to an address (the outbox file of NODE_ENV=test). */
async function codeFor(email: string): Promise<string> {
	const file = join(RUN_DIR, "outbox.jsonl");
	let code: string | undefined;
	await expect
		.poll(
			() => {
				if (!existsSync(file)) return undefined;
				const mails = readFileSync(file, "utf8")
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l) as { to: string; text: string })
					.filter((m) => m.to === email);
				code = mails.at(-1)?.text.match(/\b(\d{6})\b/)?.[1];
				return code;
			},
			{ timeout: 10_000 },
		)
		.toMatch(/^\d{6}$/);
	return code as string;
}

function mailsTo(email: string): number {
	const file = join(RUN_DIR, "outbox.jsonl");
	if (!existsSync(file)) return 0;
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter((l) => l && (JSON.parse(l) as { to: string }).to === email).length;
}

async function openHousehold(owner: Page): Promise<void> {
	await owner.goto("/");
	const household = owner.locator("details#household");
	await household.locator("summary").click();
	await expect(owner.locator("#invites")).toBeVisible();
}

test("invite, request, email sign-in, setup guide and a first note", async ({
	browser,
}) => {
	// --- the owner pairs with a code and invites an address --------------------------------
	const owner = await phone(browser);
	await owner.goto("/");
	await expect(owner.locator("#signin-email")).toBeVisible();
	await shot(owner, "01-signin");
	await owner.locator("#have-pairing-code").click();
	await owner
		.locator("#code")
		.fill(readFileSync(join(RUN_DIR, "owner-code.txt"), "utf8").trim());
	await owner.locator("form.card button[type=submit]").click();
	// The owner's guide is unfinished too: put it off.
	await expect(owner.locator("#guide")).toBeVisible();
	await owner.locator("#guide-later").click();
	await expect(owner.locator("#guide-resume")).toBeVisible();
	await openHousehold(owner);
	await owner.locator("#invite-email").fill(` ${INVITED.toUpperCase()} `);
	await owner.locator("#invites form button[type=submit]").click();
	await expect(
		owner.locator("#invites .invite", { hasText: INVITED }),
	).toContainText("not signed in yet");
	await shot(owner, "02-household-invited");

	// --- a stranger asks: the neutral answer, and a request for the owner --------------------
	const stranger = await phone(browser);
	await stranger.goto("/");
	await stranger.locator("#signin-email").fill(STRANGER);
	await stranger.getByRole("button", { name: "Continue" }).click();
	const neutral = stranger.getByText(
		"If it isn't invited yet, your request has been sent to the owner",
	);
	await expect(neutral).toBeVisible();
	await shot(stranger, "03-request-neutral");
	expect(mailsTo(STRANGER)).toBe(0);

	await openHousehold(owner);
	const request = owner.locator("#invites .request", { hasText: STRANGER });
	await expect(request).toBeVisible();
	await shot(owner, "04-household-request");
	await request.getByRole("button", { name: "Deny" }).click();
	await expect(request).toHaveCount(0);

	// --- the invited person signs in with the emailed code -----------------------------------
	const invitee = await phone(browser);
	await invitee.goto("/");
	await invitee.locator("#signin-email").fill(INVITED);
	await invitee.getByRole("button", { name: "Continue" }).click();
	// Word for word the same answer as the stranger got.
	await expect(
		invitee.getByText(
			"If it isn't invited yet, your request has been sent to the owner",
		),
	).toBeVisible();
	await invitee.locator("#signin-code").fill("000000");
	await invitee.getByRole("button", { name: "Sign in" }).click();
	await expect(invitee.getByText("That code did not work")).toBeVisible();
	await invitee.locator("#signin-code").fill(await codeFor(INVITED));
	await shot(invitee, "05-code");
	await invitee.getByRole("button", { name: "Sign in" }).click();

	// --- the setup guide ----------------------------------------------------------------------
	const guide = invitee.locator("#guide");
	await expect(guide).toBeVisible();
	await expect(invitee.locator("#guide-progress")).toHaveText("Step 1 / 6");
	await expect(invitee.locator("#guide-name")).toHaveValue("invitee");
	await shot(invitee, "06-guide-name");
	await invitee.locator("#guide-name").fill("Second user");
	await invitee.getByLabel("English").check();
	await invitee.locator("#guide-next").click();

	await expect(invitee.locator("#guide-progress")).toHaveText("Step 2 / 6");
	await expect(guide).toContainText("Connect Claude");
	await expect(invitee.locator("#agents")).toContainText("Claude");
	await shot(invitee, "07-guide-claude");
	await invitee.locator("#guide-skip").click();

	await expect(invitee.locator("#guide-progress")).toHaveText("Step 3 / 6");
	await expect(guide).toContainText("device code sign-in");
	await shot(invitee, "08-guide-codex");
	await invitee.locator("#guide-skip").click();

	await expect(invitee.locator("#guide-progress")).toHaveText("Step 4 / 6");
	await shot(invitee, "09-guide-apps");
	await invitee.locator("#guide-skip").click();

	await expect(invitee.locator("#guide-progress")).toHaveText("Step 5 / 6");
	await expect(invitee.locator("#guide-ntfy")).toHaveValue(
		/^springbud-[a-z0-9]{20}$/,
	);
	await shot(invitee, "10-guide-notify");
	await invitee.locator("#guide-skip").click();

	// Resumable: a reload comes back to the same step.
	await expect(invitee.locator("#guide-progress")).toHaveText("Step 6 / 6");
	await invitee.reload();
	await expect(invitee.locator("#guide-progress")).toHaveText("Step 6 / 6");
	await expect(guide).toContainText("Add to Home Screen");

	// --- a first note: fake microphone → upload → stub transcription and router → done ------
	await invitee.locator("#record").click();
	const current = invitee.locator("#current");
	await expect(current.locator(".chip")).toHaveText("Done", {
		timeout: 60_000,
	});
	await expect(current).toContainText("It is noon (stub router).");
	await expect(current).toContainText("What time is it?");
	await shot(invitee, "11-guide-first-note");
	await invitee.locator("#guide-next").click();

	// --- the main screen; the owner sees them joined ------------------------------------------
	await expect(guide).toHaveCount(0);
	await expect(invitee.locator("#whoami")).toContainText("Second user");
	await expect(invitee.locator("#guide-resume")).toHaveCount(0);
	await expect(invitee.locator("#history-list")).toContainText("It is noon");
	await shot(invitee, "12-main");

	await openHousehold(owner);
	await expect(
		owner.locator("#invites .invite", { hasText: INVITED }),
	).toContainText("joined");
	await expect(owner.locator("#users")).toContainText("Second user");
	await shot(owner, "13-household-joined");
});
