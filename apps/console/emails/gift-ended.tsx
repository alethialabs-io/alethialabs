// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Text } from "@react-email/components";
import { EmailLayout } from "@repo/email/components/layout";
import { primaryButton, text } from "@repo/email/components/theme";
import { BillingLegal, SummaryTable } from "./billing-shared";
import { endedEyebrow, FootLine, type GiftEmailSource, sourceNoun, sourcePhrase } from "./gift-shared";

export interface GiftEndedEmailProps {
	/** A staff gift or a guest pass. */
	source: GiftEmailSource;
	/** The organization that is on Hobby now. */
	orgName: string;
	/** When the Pro time ended, e.g. "28 Feb 2027". */
	endedLabel: string;
	/** Absolute link to Billing with the Keep Pro sheet open (`?keep=pro`). */
	restoreUrl: string;
}

/** The subject line (SPEC §5). */
export function giftEndedSubject(source: GiftEmailSource): string {
	return `Your Alethia Pro ${sourceNoun(source)} has ended`;
}

/**
 * The notice once gifted Pro time has ended and the organization dropped to Hobby, to its owners and
 * billing admins. Nothing was deleted and nobody was removed; what is over Hobby's limits is
 * view-only until Pro is restored. Sent by the outbox sender from the `credit_ended` rows.
 */
export function GiftEndedEmail({ source, orgName, endedLabel, restoreUrl }: GiftEndedEmailProps) {
	return (
		<EmailLayout preview={`${orgName} is on Hobby now. Nothing was deleted.`} legal={<BillingLegal />}>
			<Text className="a-text-3" style={text.eyebrow}>
				{endedEyebrow(source)}
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				{orgName} is on Hobby now.
			</Heading>
			<Text className="a-text-2" style={text.body}>
				The {sourcePhrase(source)} for <strong>{orgName}</strong> ended on <strong>{endedLabel}</strong>. Nothing
				was deleted and nobody was removed: your projects, members and settings are all still there. Anything
				over Hobby&apos;s limits is view-only until you restore Pro.
			</Text>

			<SummaryTable
				rows={[
					{ label: "Plan now", value: "Alethia Hobby", strong: true },
					{ label: "Pro ended", value: endedLabel },
					{ label: "View-only", value: "Other members' access, alert policies, your own runners" },
				]}
			/>

			<Button href={restoreUrl} className="a-btn" style={primaryButton}>
				Restore Pro →
			</Button>
			<FootLine>Thanks for trying Pro.</FootLine>
		</EmailLayout>
	);
}

GiftEndedEmail.PreviewProps = {
	source: "gift",
	orgName: "Acme Cloud",
	endedLabel: "28 Feb 2027",
	restoreUrl: "https://console.example.com/acme/~/settings/billing?keep=pro",
} satisfies GiftEndedEmailProps;

export default GiftEndedEmail;
