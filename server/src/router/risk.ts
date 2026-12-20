export const RISKS = [
	"none",
	"messages_others",
	"spends_money",
	"deletes_data",
	"irreversible_other",
] as const;
export type Risk = (typeof RISKS)[number];

// A deterministic safety net under the model's own classification, in Swedish and English. It
// errs on the side of asking: a false positive costs one tap, a false negative could send an
// email or spend money. Matching is on the transcript and on the router's instruction, so a note
// cannot talk its way past it.
// \b is ASCII-only even with the u flag, so "överför" or "säg upp" need letter-aware boundaries.
function words(re: RegExp): RegExp {
	return new RegExp(`(?<![\\p{L}\\p{N}])${re.source}(?![\\p{L}\\p{N}])`, "iu");
}

const S = "\\p{L}*"; // any inflection: betala → betalar, betalade; delete → deleted
const BACKSTOP: { risk: Exclude<Risk, "none">; re: RegExp }[] = [
	{
		risk: "spends_money",
		re: words(
			new RegExp(
				`(pay${S}|paid|purchas${S}|buy (?:it|this|that|now|tickets?)|order (?:a|an|some|the|me)|place an order|transfer${S} (?:money|\\d)|send money|wire money|betal${S}|köp (?:den|det|nu|biljett${S})|köp till|beställ${S}|överför${S}|swish${S})`,
			),
		),
	},
	{
		risk: "messages_others",
		re: words(
			new RegExp(
				`(e-?mail${S}|mejl${S}|mail(?:a|ar|ade)|sms${S}|text (?:him|her|them|my)|send (?:an? )?(?:email|message|text|sms|dm)|message (?:him|her|them|my)|reply to|svara (?:på|till)|skicka (?:ett |en )?(?:meddelande|mejl|mail|sms)|post (?:on|to)|publicera${S}|tweet${S})`,
			),
		),
	},
	{
		risk: "deletes_data",
		re: words(
			new RegExp(
				`(delet${S}|eras${S}|wip${S}|remove all|clear all|cancel${S} (?:my |the )?(?:subscription|order|booking|meeting|event|account)|radera${S}|ta bort alla|rensa${S}|avboka${S}|säg upp|säga upp|avsluta (?:mitt|min) (?:konto|abonnemang))`,
			),
		),
	},
];

/** The first backstop risk found in any of the texts, or null. */
export function backstopRisk(
	...texts: (string | null | undefined)[]
): Exclude<Risk, "none"> | null {
	for (const text of texts) {
		if (!text) continue;
		for (const { risk, re } of BACKSTOP) if (re.test(text)) return risk;
	}
	return null;
}

export type ApprovalPolicy = "risky" | "always" | "never";

/**
 * Whether a hand-off must wait for the user's approval. An unknown or missing model risk counts
 * as risky (fail closed).
 */
export function needsApproval(
	policy: ApprovalPolicy,
	modelRisk: string | undefined,
	backstop: Risk | null,
): boolean {
	if (policy === "always") return true;
	if (policy === "never") return false;
	if (!modelRisk || !(RISKS as readonly string[]).includes(modelRisk))
		return true;
	return modelRisk !== "none" || backstop !== null;
}
