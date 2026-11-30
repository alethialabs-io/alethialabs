// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Link, Section, Text } from "@react-email/components";
import { EmailLayout } from "../components/layout";
import { primaryButton, text } from "../components/theme";

export interface EnterpriseWelcomeEmailProps {
	/** A signed contract, or a pilot before one. */
	kind: "contract" | "pilot";
	/** The organization Enterprise is on. */
	orgName: string;
	/** What Enterprise unlocks, one short line each. */
	unlocked: readonly string[];
	/** Seats on the contract or the pilot. */
	seats: number;
	/** When the contract (or the pilot) started, e.g. "1 Dec 2026". */
	startsLabel: string;
	/** When the contract (or the pilot) ends, e.g. "30 Nov 2027". */
	endsLabel: string;
	/** The countersigned order form's reference; null for a pilot. */
	orderFormReference: string | null;
	/** Who to contact: the deal's sales owner. */
	contactEmail: string;
	/** Absolute link to the organization's billing page in the console. */
	billingUrl: string;
}

/** The subject line. */
export function enterpriseWelcomeSubject(kind: EnterpriseWelcomeEmailProps["kind"], orgName: string): string {
	return kind === "pilot" ? `Your Enterprise pilot is on for ${orgName}` : `Enterprise is on for ${orgName}`;
}

/** One label and value row of the contract table. */
function Row({ label, value }: { label: string; value: string }) {
	return (
		<tr>
			<td className="a-text-3" style={{ ...text.body, padding: "6px 16px 6px 0", verticalAlign: "top", whiteSpace: "nowrap" }}>
				{label}
			</td>
			<td className="a-text" style={{ ...text.body, padding: "6px 0", verticalAlign: "top" }}>
				{value}
			</td>
		</tr>
	);
}

/**
 * The welcome when Enterprise starts on an organization (#8227, artboard e of the 2026-11-30 sign-off):
 * to its owners, once. When it started, what is unlocked, the contract's facts, and who to contact.
 * Plain, readable as text, one button.
 */
export function EnterpriseWelcomeEmail({
	kind,
	orgName,
	unlocked,
	seats,
	startsLabel,
	endsLabel,
	orderFormReference,
	contactEmail,
	billingUrl,
}: EnterpriseWelcomeEmailProps) {
	const pilot = kind === "pilot";
	return (
		<EmailLayout
			preview={`Enterprise is on for ${orgName} until ${endsLabel}.`}
			legal={<>You&apos;re getting this because you&apos;re an owner of {orgName} on Alethia.</>}
		>
			<Heading as="h2" className="a-text" style={text.heading}>
				{pilot ? `Your Enterprise pilot is on for ${orgName}` : `Enterprise is on for ${orgName}`}
			</Heading>
			<Text className="a-text-2" style={text.body}>
				Hello,
			</Text>
			<Text className="a-text-2" style={text.body}>
				Your {pilot ? "pilot" : "contract"} started on {startsLabel}. Everyone in {orgName} now has the Enterprise
				features below. You don&apos;t need to do anything for them to work.
			</Text>
			<Text className="a-text-3" style={{ ...text.eyebrow, marginTop: "20px" }}>
				What&apos;s unlocked
			</Text>
			{unlocked.map((line) => (
				<Text key={line} className="a-text-2" style={{ ...text.body, margin: "0 0 6px" }}>
					· {line}
				</Text>
			))}
			<Text className="a-text-3" style={{ ...text.eyebrow, marginTop: "20px" }}>
				{pilot ? "Your pilot" : "Your contract"}
			</Text>
			<Section>
				<table cellPadding={0} cellSpacing={0} role="presentation" style={{ width: "100%", borderCollapse: "collapse" }}>
					<tbody>
						<Row label={pilot ? "Runs" : "Term"} value={`${startsLabel} to ${endsLabel}`} />
						<Row label="Seats" value={String(seats)} />
						{orderFormReference ? <Row label="Order form" value={orderFormReference} /> : null}
					</tbody>
				</table>
			</Section>
			<Text className="a-text-2" style={{ ...text.body, marginTop: "16px" }}>
				{pilot
					? "The pilot costs nothing. When you're ready to sign, your account lead sends the contract."
					: "We'll email you 60, 30 and 7 days before the contract ends."}
			</Text>
			<Button href={billingUrl} className="a-btn" style={primaryButton}>
				Open billing
			</Button>
			<Text className="a-text-2" style={{ ...text.body, marginTop: "16px" }}>
				Questions? Write to your account lead at <Link href={`mailto:${contactEmail}`}>{contactEmail}</Link>.
			</Text>
		</EmailLayout>
	);
}

EnterpriseWelcomeEmail.PreviewProps = {
	kind: "contract",
	orgName: "Moorfield Analytics",
	unlocked: ["Single sign-on with SAML", "Custom roles", "Audit log export", "SLA and named support"],
	seats: 40,
	startsLabel: "1 Dec 2026",
	endsLabel: "30 Nov 2027",
	orderFormReference: "OF-2026-0142",
	contactEmail: "sales@alethialabs.io",
	billingUrl: "https://console.example.com/moorfield/~/settings/billing",
} satisfies EnterpriseWelcomeEmailProps;

export default EnterpriseWelcomeEmail;
