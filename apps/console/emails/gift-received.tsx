// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Text } from "@react-email/components";
import { EmailLayout } from "@repo/email/components/layout";
import { fonts, primaryButton, text } from "@repo/email/components/theme";
import { Callout, SummaryTable } from "./billing-shared";
import { FootLine } from "./gift-shared";

export interface GiftReceivedEmailProps {
	/** The gift's term in months (1, 3 or 12). */
	termMonths: number;
	/** The last day the link can be redeemed, e.g. "28 Dec 2026". */
	redeemByLabel: string;
	/** The code, as staff were shown it once. */
	code: string;
	/** Absolute link to the gift landing (`/gift/{code}`). */
	redeemUrl: string;
	/** Absolute link to the typed-code page (`/redeem`), named in the footer line. */
	redeemPageUrl: string;
	/** An optional note from the staff member, and their first name. */
	note?: { from: string; body: string } | null;
}

/** "1 month" / "3 months". */
export function monthsPhrase(termMonths: number): string {
	return termMonths === 1 ? "1 month" : `${termMonths} months`;
}

/** The subject line (SPEC §5). */
export function giftReceivedSubject(termMonths: number): string {
	return `You've been given ${monthsPhrase(termMonths)} of Alethia Pro`;
}

/** The footer legal line: the recipient may not be anyone's billing admin yet. */
function GiftLegal() {
	return <>You&apos;re receiving this because Alethia Labs sent you a gift of Alethia Pro.</>;
}

/**
 * The email that carries a staff gift link: what it is, the redeem-by date, how it applies to an
 * organization that already pays (credit) or is on Enterprise (already included), and the code to
 * type in by hand.
 */
export function GiftReceivedEmail({ termMonths, redeemByLabel, code, redeemUrl, redeemPageUrl, note }: GiftReceivedEmailProps) {
	const months = monthsPhrase(termMonths);
	return (
		<EmailLayout preview={`Redeem it by ${redeemByLabel}. No card needed.`} legal={<GiftLegal />}>
			<Text className="a-text-3" style={text.eyebrow}>
				Gift
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				{months} of Pro, on us.
			</Heading>
			<Text className="a-text-2" style={text.body}>
				Alethia Labs has given you {months} of Alethia Pro. Open the link, sign in or create an account, and choose
				the organization it&apos;s for. It applies at once, with no card.
			</Text>

			<SummaryTable
				rows={[
					{ label: "Plan", value: "Alethia Pro" },
					{ label: "Length", value: months },
					{ label: "Redeem by", value: redeemByLabel, strong: true },
				]}
			/>

			{note ? <Callout label={`A note from ${note.from}`}>{note.body}</Callout> : null}
			<Callout label="Already paying?">
				If your organization already pays for Pro, the gift becomes credit and your next renewal moves back {months}.
				Organizations on Enterprise already have everything in Pro.
			</Callout>

			<Button href={redeemUrl} className="a-btn" style={primaryButton}>
				Redeem your gift →
			</Button>
			<FootLine>
				Or enter the code <span style={{ fontFamily: fonts.mono }}>{code}</span> at {redeemPageUrl}.
			</FootLine>
		</EmailLayout>
	);
}

GiftReceivedEmail.PreviewProps = {
	termMonths: 3,
	redeemByLabel: "28 Dec 2026",
	code: "GIFT-7K3QD-M9XDA-P2WNR-8HTNV",
	redeemUrl: "https://console.example.com/gift/GIFT-7K3QD-M9XDA-P2WNR-8HTNV",
	redeemPageUrl: "https://console.example.com/redeem",
	note: null,
} satisfies GiftReceivedEmailProps;

export default GiftReceivedEmail;
