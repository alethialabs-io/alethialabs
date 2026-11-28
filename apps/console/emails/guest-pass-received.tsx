// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Text } from "@react-email/components";
import { EmailLayout } from "@repo/email/components/layout";
import { colors, fonts, primaryButton, text } from "@repo/email/components/theme";
import { Callout, SummaryTable } from "./billing-shared";

export interface GuestPassReceivedEmailProps {
	/** The sender's full name, e.g. "Ana Petrova". */
	senderName: string;
	/** The sender's first name, for the heading and the note's label. */
	senderFirstName: string;
	/** The organization the pass is from. */
	senderOrgName: string;
	/** The last day the link can be redeemed, e.g. "28 Dec 2026". */
	redeemByLabel: string;
	/** Absolute link to the guest-pass landing (`/pass/{code}`). */
	redeemUrl: string;
	/** An optional line from the sender. */
	note?: string | null;
}

/** The subject line (gift-design SPEC §5). */
export function guestPassReceivedSubject(senderName: string): string {
	return `${senderName} sent you 14 days of Alethia Pro`;
}

/** The footer legal line: the recipient has no Alethia account yet, as far as anyone knows. */
function PassLegal() {
	return <>You&apos;re receiving this because someone on Alethia sent you a guest pass.</>;
}

/**
 * The email that carries a guest pass (#8004): who sent it and from which organization, their note,
 * the redeem-by date, and who passes are for. Sent once, by `emailGuestPass`, at the moment the pass
 * is issued — the code is in the link and is never stored in the clear.
 */
export function GuestPassReceivedEmail({
	senderName,
	senderFirstName,
	senderOrgName,
	redeemByLabel,
	redeemUrl,
	note,
}: GuestPassReceivedEmailProps) {
	return (
		<EmailLayout preview={`A guest pass from ${senderOrgName}. No card needed.`} legal={<PassLegal />}>
			<Text className="a-text-3" style={text.eyebrow}>
				Guest pass
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				14 days of Pro, from {senderFirstName}.
			</Heading>
			<Text className="a-text-2" style={text.body}>
				{senderName} from {senderOrgName} sent you a guest pass for Alethia, the multi-cloud Kubernetes control
				plane. It gives one of your organizations 14 days of Pro, with no card.
			</Text>

			{note ? <Callout label={`${senderFirstName} wrote`}>{note}</Callout> : null}

			<SummaryTable
				rows={[
					{ label: "Plan", value: "Alethia Pro" },
					{ label: "Length", value: "14 days" },
					{ label: "Redeem by", value: redeemByLabel, strong: true },
				]}
			/>

			<Button href={redeemUrl} className="a-btn" style={primaryButton}>
				Start 14 days of Pro →
			</Button>
			<Text
				className="a-text-3"
				style={{ fontFamily: fonts.sans, fontSize: "13px", lineHeight: "1.6", color: colors.textTertiary, margin: "22px 0 0" }}
			>
				Guest passes are for people whose organizations have never had a paid plan, one per person.
			</Text>
		</EmailLayout>
	);
}

GuestPassReceivedEmail.PreviewProps = {
	senderName: "Ana Petrova",
	senderFirstName: "Ana",
	senderOrgName: "Acme Cloud",
	redeemByLabel: "28 Dec 2026",
	redeemUrl: "https://alethialabs.io/pass/PASS-7K3QD-M9XDA-P2WNR-8HTNV",
	note: "Try it on the staging cluster first — the plan view is the bit I wanted you to see.",
} satisfies GuestPassReceivedEmailProps;

export default GuestPassReceivedEmail;
