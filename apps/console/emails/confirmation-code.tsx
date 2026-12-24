// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Heading, Link, Section, Text } from "@react-email/components";
import { EmailLayout } from "@repo/email/components/layout";
import { footerLegalLink } from "@repo/email/components/footer";
import { colors, fonts, radii, text } from "@repo/email/components/theme";

export const subject = "Your Alethia verification code";

/**
 * What the code is for. One Better Auth route sends both, so the sender decides from the address:
 * `sign-up` when no account has it yet, `sign-in` otherwise.
 */
export type CodePurpose = "sign-in" | "sign-up";

interface ConfirmationCodeEmailProps {
	code?: string;
	expiryMinutes?: number;
	purpose?: CodePurpose;
	/** The support inbox the footer names: the deployment's, from `supportAddress()`. Required, so no
	 * sender can fall back to an address written into the template. */
	supportEmail: string;
}

/** The words that differ between a sign-in code and a sign-up code. */
const COPY: Record<CodePurpose, { heading: string; body: string; why: string; ignore: string }> = {
	"sign-in": {
		heading: "Confirm your email address",
		body: "Enter this code to finish signing in to Alethia. Codes are single-use and tied to this request.",
		why: "Sent by Alethia Labs because a sign-in to Alethia was requested with this address.",
		ignore:
			"Didn't request this? You can safely ignore this email — no one can sign in without the code, and nothing was changed on your account.",
	},
	"sign-up": {
		heading: "Confirm your email to create your account",
		body: "Enter this code to finish creating your Alethia account. Codes are single-use and tied to this request.",
		why: "Sent by Alethia Labs because an Alethia account was requested with this address.",
		ignore:
			"Didn't request this? You can safely ignore this email — no account is created without the code.",
	},
};

/** The sign-in or sign-up verification code (replaces the magic link). */
export function ConfirmationCodeEmail({
	code = "418902",
	expiryMinutes = 10,
	purpose = "sign-in",
	supportEmail,
}: ConfirmationCodeEmailProps) {
	const grouped =
		code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
	const copy = COPY[purpose];

	return (
		<EmailLayout
			preview={`Your Alethia verification code: ${code}`}
			legal={
				<>
					{copy.why} Questions?{" "}
					<Link
						href={`mailto:${supportEmail}`}
						className="a-text-2"
						style={footerLegalLink}
					>
						{supportEmail}
					</Link>{" "}
					·{" "}
					<Link
						href="https://alethialabs.io/privacy"
						className="a-text-2"
						style={footerLegalLink}
					>
						Privacy
					</Link>{" "}
					·{" "}
					<Link
						href="https://alethialabs.io/terms"
						className="a-text-2"
						style={footerLegalLink}
					>
						Terms
					</Link>
				</>
			}
		>
			<Text className="a-text-3" style={text.eyebrow}>
				Verify your email
			</Text>
			<Heading as="h2" className="a-text" style={text.heading}>
				{copy.heading}
			</Heading>
			<Text className="a-text-2" style={text.body}>
				{copy.body}
			</Text>

			<Section
				className="a-sunken a-border-strong"
				style={{
					margin: "4px 0 22px",
					border: `1px solid ${colors.borderStrong}`,
					borderRadius: radii.md,
					backgroundColor: colors.surfaceSunken,
					padding: "26px 24px",
					textAlign: "center",
				}}
			>
				<Text
					className="a-text"
					style={{
						fontFamily: fonts.mono,
						fontSize: "38px",
						fontWeight: 500,
						letterSpacing: "0.22em",
						color: colors.textPrimary,
						margin: 0,
					}}
				>
					{grouped}
				</Text>
				<Text
					className="a-text-3"
					style={{
						fontFamily: fonts.mono,
						fontSize: "11px",
						letterSpacing: "0.08em",
						color: colors.textTertiary,
						margin: "14px 0 0",
					}}
				>
					Expires in {expiryMinutes} minutes
				</Text>
			</Section>

			<Text
				className="a-text-3"
				style={{
					...text.body,
					fontSize: "13px",
					color: colors.textTertiary,
					margin: 0,
				}}
			>
				{copy.ignore}
			</Text>
		</EmailLayout>
	);
}

ConfirmationCodeEmail.PreviewProps = {
	code: "418902",
	expiryMinutes: 10,
	purpose: "sign-in",
	supportEmail: "support@alethialabs.io",
} satisfies ConfirmationCodeEmailProps;

export default ConfirmationCodeEmail;
