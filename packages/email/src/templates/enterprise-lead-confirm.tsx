// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Text } from "@react-email/components";
import { EmailLayout } from "../components/layout";
import { primaryButton, text } from "../components/theme";

export interface EnterpriseLeadConfirmEmailProps {
	/** The company the form named. */
	company: string;
	/** The confirmation link; the token rides in its fragment. */
	confirmUrl: string;
	/** How long the link works, e.g. "7 days". */
	validFor: string;
}

/** The subject line. */
export const enterpriseLeadConfirmSubject = "Confirm your request to Alethia sales";

/**
 * The confirmation link for a contact-sales request sent from the public form (#8227). The request
 * reaches the sales team only once the link is followed, so nothing is sent on behalf of an address
 * whose owner did not ask.
 */
export function EnterpriseLeadConfirmEmail({ company, confirmUrl, validFor }: EnterpriseLeadConfirmEmailProps) {
	return (
		<EmailLayout
			preview="Confirm your email address so we can reply."
			legal={<>You&apos;re receiving this because this address was entered in the contact form on alethialabs.io. If it wasn&apos;t you, ignore this email: nothing is sent on.</>}
		>
			<Text className="a-text-3" style={text.eyebrow}>
				Contact sales
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				Confirm your request.
			</Heading>
			<Text className="a-text-2" style={text.body}>
				We received a request to talk to Alethia sales for <strong>{company}</strong>. Confirm that this is your
				address and we&apos;ll pass it to the team, who will reply here.
			</Text>
			<Button href={confirmUrl} className="a-btn" style={primaryButton}>
				Confirm my request →
			</Button>
			<Text className="a-text-2" style={{ ...text.body, marginTop: "16px" }}>
				The link works for {validFor}.
			</Text>
		</EmailLayout>
	);
}

EnterpriseLeadConfirmEmail.PreviewProps = {
	company: "Halden Systems",
	confirmUrl: "https://alethialabs.io/contact-sales/confirm#token=example",
	validFor: "7 days",
} satisfies EnterpriseLeadConfirmEmailProps;

export default EnterpriseLeadConfirmEmail;
