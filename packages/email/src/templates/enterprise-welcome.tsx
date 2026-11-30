// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button, Heading, Link, Text } from "@react-email/components";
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
	/** When the contract (or the pilot) ends, e.g. "30 Nov 2027". */
	endsLabel: string;
	/** Who to contact: the deal's sales owner. */
	contactEmail: string;
	/** Absolute link to the organization in the console. */
	consoleUrl: string;
}

/** The subject line. */
export function enterpriseWelcomeSubject(kind: EnterpriseWelcomeEmailProps["kind"], orgName: string): string {
	return kind === "pilot" ? `Your Alethia Enterprise pilot for ${orgName} has started` : `Alethia Enterprise is on for ${orgName}`;
}

/**
 * The welcome when Enterprise starts on an organization (#8227): to its owners, once. What is unlocked,
 * when the contract ends, and who to contact. Plain and transactional: no offer, no upsell.
 */
export function EnterpriseWelcomeEmail({ kind, orgName, unlocked, seats, endsLabel, contactEmail, consoleUrl }: EnterpriseWelcomeEmailProps) {
	const what = kind === "pilot" ? "pilot" : "contract";
	return (
		<EmailLayout
			preview={`Enterprise is on for ${orgName} until ${endsLabel}.`}
			legal={<>You&apos;re receiving this because you own the {orgName} organization on Alethia.</>}
		>
			<Text className="a-text-3" style={text.eyebrow}>
				{kind === "pilot" ? "Enterprise pilot" : "Enterprise"}
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				Enterprise is on for {orgName}.
			</Heading>
			<Text className="a-text-2" style={text.body}>
				Your {what} covers {seats} seats and runs until <strong>{endsLabel}</strong>. Everyone in the organization
				has these now:
			</Text>
			{unlocked.map((line) => (
				<Text key={line} className="a-text-2" style={{ ...text.body, margin: "0 0 6px" }}>
					· {line}
				</Text>
			))}
			<Text className="a-text-2" style={{ ...text.body, marginTop: "16px" }}>
				Questions about the {what}, seats or invoices go to{" "}
				<Link href={`mailto:${contactEmail}`}>{contactEmail}</Link>.
			</Text>
			<Button href={consoleUrl} className="a-btn" style={primaryButton}>
				Open the console →
			</Button>
		</EmailLayout>
	);
}

EnterpriseWelcomeEmail.PreviewProps = {
	kind: "contract",
	orgName: "Halden Systems",
	unlocked: ["Single sign-on", "Custom roles", "Activity export", "Priority queue"],
	seats: 25,
	endsLabel: "30 Nov 2027",
	contactEmail: "sales@alethialabs.io",
	consoleUrl: "https://console.example.com/halden",
} satisfies EnterpriseWelcomeEmailProps;

export default EnterpriseWelcomeEmail;
