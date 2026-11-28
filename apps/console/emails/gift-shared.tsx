// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared copy and pieces for the gift and guest-pass emails (#8005): the ending reminders, the ended
// notice and the gift-received email. The words are the signed-off design's (gift design SPEC §5);
// keeping them here means a gift and a guest pass say the same thing where they mean the same thing.

import { Text } from "@react-email/components";
import { formatMoney } from "@repo/format";
import { colors, fonts } from "@repo/email/components/theme";
import { planUnitAmountCents, type SupportedCurrency } from "@repo/plan-catalog";
import type { ReactNode } from "react";

/** Where gifted Pro time came from: a staff gift, or another organization's guest pass. */
export type GiftEmailSource = "gift" | "guest_pass";

/** The noun the copy uses for a source: "Pro gift" / "guest pass". */
export function sourcePhrase(source: GiftEmailSource): string {
	return source === "gift" ? "Pro gift" : "guest pass";
}

/** The short noun for a subject line: "gift" / "guest pass". */
export function sourceNoun(source: GiftEmailSource): string {
	return source === "gift" ? "gift" : "guest pass";
}

/** The summary's plan row: "Alethia Pro (gift)" / "Alethia Pro (guest pass)". */
export function planRowValue(source: GiftEmailSource): string {
	return `Alethia Pro (${sourceNoun(source)})`;
}

/** The eyebrow before the end: "Gift ending" / "Guest pass ending". */
export function endingEyebrow(source: GiftEmailSource): string {
	return source === "gift" ? "Gift ending" : "Guest pass ending";
}

/** The eyebrow once it ended: "Gift ended" / "Guest pass ended". */
export function endedEyebrow(source: GiftEmailSource): string {
	return source === "gift" ? "Gift ended" : "Guest pass ended";
}

/**
 * What happens if nobody keeps Pro. A gift names what turns view-only; a guest pass — 14 days, rarely
 * long enough to set up runners or alert policies — says it once, shorter (SPEC §5).
 */
export function ifNothingSentence(source: GiftEmailSource, orgName: string): string {
	const base = `${orgName} moves to the free Hobby plan. Nothing is deleted and nobody is removed.`;
	return source === "gift"
		? `${base} Anything over Hobby's limits becomes view-only until you restore Pro: other members' access, alert policies and your own runners, which finish what's running and take no new jobs.`
		: `${base} Anything over Hobby's limits becomes view-only until you restore Pro.`;
}

/**
 * The summary's "Then" row: what keeping Pro costs, from the plan catalog. With a known seat count it
 * is the monthly total ("€72.00 a month, if you keep it"); without one, the per-seat price ("€18.00
 * per seat a month, if you keep it"). Null when the catalog has no price in `currency`, so the row is
 * dropped rather than invented.
 */
export function thenRowValue(seats: number | null, currency: SupportedCurrency): string | null {
	let unit: number;
	try {
		unit = planUnitAmountCents("team", currency);
	} catch {
		return null;
	}
	if (seats !== null && seats > 0) return `${formatMoney(unit * seats, currency)} a month, if you keep it`;
	return `${formatMoney(unit, currency)} per seat a month, if you keep it`;
}

/** A small closing line under the button ("Thanks for trying Pro."). */
export function FootLine({ children }: { children: ReactNode }): ReactNode {
	return (
		<Text
			className="a-text-3"
			style={{
				fontFamily: fonts.sans,
				fontSize: "13px",
				lineHeight: "1.6",
				color: colors.textTertiary,
				margin: "22px 0 0",
			}}
		>
			{children}
		</Text>
	);
}
