// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Text } from "@react-email/components";
import { EmailLayout } from "@repo/email/components/layout";
import { primaryButton, text } from "@repo/email/components/theme";
import { BillingLegal, Callout, type SummaryRow, SummaryTable } from "./billing-shared";
import {
	endingEyebrow,
	type GiftEmailSource,
	ifNothingSentence,
	planRowValue,
	sourceNoun,
	sourcePhrase,
} from "./gift-shared";

/** How far ahead of the end a reminder goes out: 7 or 1 days for a gift, 3 or 1 for a guest pass. */
export type GiftEndingLeadDays = 7 | 3 | 1;

export interface GiftEndingEmailProps {
	/** A staff gift or a guest pass. */
	source: GiftEmailSource;
	/** Days left: 7 (gift), 3 (guest pass) or 1 (either). */
	leadDays: GiftEndingLeadDays;
	/** The organization the Pro time is on. */
	orgName: string;
	/** When the Pro time ends, e.g. "28 Feb 2027". */
	endsLabel: string;
	/** What keeping Pro costs ("€72.00 a month, if you keep it"), or null to leave the row out. */
	thenLabel: string | null;
	/** Absolute link to Billing with the Keep Pro sheet open (`?keep=pro`). */
	keepUrl: string;
}

/** The subject line for a reminder (SPEC §5). */
export function giftEndingSubject(source: GiftEmailSource, leadDays: GiftEndingLeadDays): string {
	const noun = sourceNoun(source);
	return leadDays === 1
		? `Your Alethia Pro ${noun} ends tomorrow`
		: `Your Alethia Pro ${noun} ends in ${leadDays} days`;
}

/**
 * The reminder before gifted Pro time ends, to the organization's owners and billing admins: a gift
 * 7 days and 1 day before, a guest pass 3 days and 1 day before. It says when Pro ends, what keeping
 * it costs, and what happens if nobody does — the org moves to Hobby and nothing is deleted. Sent by
 * the outbox sender (lib/gifts/notice-sender.ts) from the `credit_ending_*` rows.
 */
export function GiftEndingEmail({ source, leadDays, orgName, endsLabel, thenLabel, keepUrl }: GiftEndingEmailProps) {
	const lastDay = leadDays === 1;
	const rows: SummaryRow[] = [
		{ label: "Plan", value: planRowValue(source) },
		{ label: "Ends", value: endsLabel, strong: true },
	];
	if (thenLabel) rows.push({ label: "Then", value: thenLabel });
	return (
		<EmailLayout
			preview={lastDay ? `Keep Pro for ${orgName} before ${endsLabel}.` : `Pro for ${orgName} ends on ${endsLabel}.`}
			legal={<BillingLegal />}
		>
			<Text className="a-text-3" style={text.eyebrow}>
				{endingEyebrow(source)}
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				{lastDay ? "Pro ends tomorrow." : `${leadDays} days of Pro left.`}
			</Heading>
			<Text className="a-text-2" style={text.body}>
				The {sourcePhrase(source)} for <strong>{orgName}</strong> ends on <strong>{endsLabel}</strong>.{" "}
				{lastDay
					? "One click keeps it; you add a payment method and the first charge is on that date."
					: "Keep Pro by adding a payment method — you won't be charged until then."}
			</Text>

			<SummaryTable rows={rows} />

			<Callout label={lastDay ? "Tomorrow, if you do nothing" : "If you do nothing"}>
				{ifNothingSentence(source, orgName)}
			</Callout>

			<Button href={keepUrl} className="a-btn" style={primaryButton}>
				Keep Pro →
			</Button>
		</EmailLayout>
	);
}

GiftEndingEmail.PreviewProps = {
	source: "gift",
	leadDays: 7,
	orgName: "Acme Cloud",
	endsLabel: "28 Feb 2027",
	thenLabel: "€72.00 a month, if you keep it",
	keepUrl: "https://console.example.com/acme/~/settings/billing?keep=pro",
} satisfies GiftEndingEmailProps;

export default GiftEndingEmail;
