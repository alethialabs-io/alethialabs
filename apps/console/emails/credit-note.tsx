// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Text } from "@react-email/components";
import { EmailLayout } from "@repo/email/components/layout";
import { primaryButton, text } from "@repo/email/components/theme";
import { BillingLegal, SummaryTable } from "./billing-shared";

export interface CreditNoteEmailProps {
	/** Organization the refunded payment belongs to. */
	orgName: string;
	/** Formatted amount refunded, e.g. "$58.00". */
	amountLabel: string;
	/** The credit note's number (ten Arabic digits). */
	creditNoteNumber: string;
	/** The number of the фактура it corrects. */
	invoiceNumber: string;
	/** Absolute link to the org's billing settings. */
	billingUrl?: string;
}

/** Subject line for a credit note. */
export function subject(props: Pick<CreditNoteEmailProps, "creditNoteNumber">): string {
	return `Your Alethia credit note ${props.creditNoteNumber}`;
}

/** Sent when a refund's credit note (кредитно известие) is issued; the sender attaches its PDF. */
export function CreditNoteEmail({
	orgName,
	amountLabel,
	creditNoteNumber,
	invoiceNumber,
	billingUrl = "https://alethialabs.io/dashboard/settings/billing",
}: CreditNoteEmailProps) {
	return (
		<EmailLayout preview={`Credit note for your refund of ${amountLabel}.`} legal={<BillingLegal />}>
			<Text className="a-text-3" style={text.eyebrow}>
				Credit note
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				Your refund is documented.
			</Heading>
			<Text className="a-text-2" style={text.body}>
				We refunded <strong>{amountLabel}</strong> to <strong>{orgName}</strong>. The credit note that
				corrects invoice {invoiceNumber} is attached as a PDF. Keep it with that invoice for your records.
			</Text>

			<SummaryTable
				rows={[
					{ label: "Credit note", value: creditNoteNumber },
					{ label: "Corrects invoice", value: invoiceNumber },
					{ label: "Refunded", value: amountLabel, strong: true },
				]}
			/>

			<Button href={billingUrl} className="a-btn" style={primaryButton}>
				View billing →
			</Button>
		</EmailLayout>
	);
}

CreditNoteEmail.PreviewProps = {
	orgName: "Acme Cloud",
	amountLabel: "$58.00",
	creditNoteNumber: "0000000002",
	invoiceNumber: "0000000001",
	billingUrl: "https://alethialabs.io/dashboard/settings/billing",
} satisfies CreditNoteEmailProps;

export default CreditNoteEmail;
