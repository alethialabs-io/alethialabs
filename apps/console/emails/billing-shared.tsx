// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared pieces for the transactional billing emails (receipt, dunning, trial,
// cancellation, credit pack). Keeps the per-email templates focused on their copy
// while the legal footer + the key/value summary table stay in one place.

import { Link, Section, Text } from "@react-email/components";
import { type EmailLanguage, footerLegalLink } from "@repo/email/components/footer";
import { colors, fonts, radii, text } from "@repo/email/components/theme";
import type { ConsumerLocale } from "@repo/legal/commerce";
import type { ReactNode } from "react";

/** The email layout's language for a consumer locale: `bg` for `bg-BG`, English otherwise. */
export function emailLanguage(locale: ConsumerLocale): EmailLanguage {
	return locale === "bg-BG" ? "bg" : "en";
}

/**
 * The Bulgarian footer's link labels (#8542). Two are the names the sealed Bulgarian Terms
 * (packages/legal/src/pages/terms.tsx, `#bg`) give those documents — its own heading „Общи условия“
 * and its link „Политика за поверителност“ — and tests/lib/email/order-confirmation.test.ts holds them
 * to that page. „Настройки за плащане“ is a navigation label translated here, after the Terms' own
 * phrase „настройките за плащане в конзолата“.
 */
export const BG_FOOTER_LINK_LABELS = {
	billing: "Настройки за плащане",
	privacy: "Политика за поверителност",
	terms: "Общи условия",
} as const;

/**
 * Why the recipient gets a billing email. It is an email notice, not sealed legal text, so each
 * language has its own wording; the Bulgarian line was written on 2026-12-03 at the founder's request (#8542).
 */
const BILLING_REASON_EN = "You're receiving this because you manage billing for an Alethia organization.";
const BILLING_REASON_BG = "Получавате този имейл, защото управлявате плащанията на организация в Alethia.";

/**
 * Standard footer legal line for billing emails (receipt/invoice stream), in the email's language.
 * English is unchanged; Bulgarian links the Bulgarian Terms and names the documents as they do.
 */
export function BillingLegal({ locale = "en" }: { locale?: ConsumerLocale } = {}): ReactNode {
	if (locale === "bg-BG") {
		return (
			<>
				{BILLING_REASON_BG}{" "}
				<Link
					href="https://alethialabs.io/dashboard/settings/billing"
					className="a-text-2"
					style={footerLegalLink}
				>
					{BG_FOOTER_LINK_LABELS.billing}
				</Link>{" "}
				·{" "}
				<Link
					href="https://alethialabs.io/privacy"
					className="a-text-2"
					style={footerLegalLink}
				>
					{BG_FOOTER_LINK_LABELS.privacy}
				</Link>{" "}
				·{" "}
				<Link
					href="https://alethialabs.io/terms#bg"
					className="a-text-2"
					style={footerLegalLink}
				>
					{BG_FOOTER_LINK_LABELS.terms}
				</Link>
			</>
		);
	}
	return (
		<>
			You&apos;re receiving this because you manage billing for an Alethia
			organization. Manage{" "}
			<Link
				href="https://alethialabs.io/dashboard/settings/billing"
				className="a-text-2"
				style={footerLegalLink}
			>
				billing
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
	);
}

export interface SummaryRow {
	label: string;
	value: ReactNode;
	/** Render as the emphasized total row (heavier, top-bordered). */
	strong?: boolean;
}

/**
 * A bordered key/value summary card — the amount/plan/period breakdown shown on
 * receipts and dunning emails. Grayscale, squared, mono values to match the system.
 */
export function SummaryTable({ rows }: { rows: SummaryRow[] }): ReactNode {
	return (
		<Section
			className="a-sunken a-border"
			style={{
				backgroundColor: colors.surfaceSunken,
				border: `1px solid ${colors.border}`,
				borderRadius: radii.md,
				padding: "6px 18px",
				margin: "4px 0 26px",
			}}
		>
			{rows.map((row, i) => (
				<Section
					key={row.label}
					className="a-border"
					style={{
						padding: "12px 0",
						borderTop:
							i === 0
								? undefined
								: `1px solid ${row.strong ? colors.borderStrong : colors.border}`,
					}}
				>
					<span
						className="a-text-3"
						style={{
							fontFamily: fonts.sans,
							fontSize: "13px",
							color: colors.textTertiary,
							display: "inline-block",
							width: "45%",
							verticalAlign: "top",
						}}
					>
						{row.label}
					</span>
					<span
						className={row.strong ? "a-text" : "a-text-2"}
						style={{
							fontFamily: fonts.mono,
							fontSize: row.strong ? "14px" : "13px",
							fontWeight: row.strong ? 600 : 400,
							color: row.strong ? colors.textPrimary : colors.textSecondary,
							display: "inline-block",
							width: "55%",
							textAlign: "right",
							verticalAlign: "top",
						}}
					>
						{row.value}
					</span>
				</Section>
			))}
		</Section>
	);
}

export interface FeatureRow {
	title: string;
	detail?: string;
}

/**
 * A ladder of title+detail rows with a marker in the gutter — the "what's included"
 * / "what happens next" list. Mirrors welcome.tsx's numbered-step device: a mono
 * marker (a number when `numbered`, else a ✓), a bold title, and a secondary detail,
 * each row divided by a hairline border.
 */
export function FeatureRows({
	rows = [],
	numbered = false,
}: {
	rows?: FeatureRow[];
	numbered?: boolean;
}): ReactNode {
	return (
		<Section style={{ margin: "4px 0 26px" }}>
			{rows.map((row, i) => (
				<Section
					key={row.title}
					className="a-border"
					style={{
						padding: "13px 0",
						borderTop: `1px solid ${colors.border}`,
						borderBottom:
							i === rows.length - 1 ? `1px solid ${colors.border}` : undefined,
					}}
				>
					<span
						className="a-text-3"
						style={{
							fontFamily: fonts.mono,
							fontSize: "11px",
							letterSpacing: numbered ? "0.1em" : "0",
							color: colors.textTertiary,
							marginRight: "14px",
							verticalAlign: "top",
						}}
					>
						{numbered ? String(i + 1).padStart(2, "0") : "✓"}
					</span>
					<span
						className="a-text-2"
						style={{
							fontFamily: fonts.sans,
							fontSize: "13.5px",
							lineHeight: "1.5",
							color: colors.textSecondary,
						}}
					>
						<strong
							className="a-text"
							style={{ color: colors.textPrimary, fontWeight: 500 }}
						>
							{row.title}
						</strong>
						{row.detail ? <> {row.detail}</> : null}
					</span>
				</Section>
			))}
		</Section>
	);
}

/**
 * A bordered sunken note box — a small mono label over a line of body copy. Used for
 * the "what happens next" / reassurance beat that gives the billing emails the same
 * narrative depth as welcome.tsx (intro → device → CTA).
 */
export function Callout({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}): ReactNode {
	return (
		<Section
			className="a-sunken a-border"
			style={{
				backgroundColor: colors.surfaceSunken,
				border: `1px solid ${colors.border}`,
				borderRadius: radii.md,
				padding: "14px 18px",
				margin: "4px 0 26px",
			}}
		>
			<Text
				className="a-text-3"
				style={{ ...text.eyebrow, margin: "0 0 6px" }}
			>
				{label}
			</Text>
			<Text
				className="a-text-2"
				style={{ ...text.body, fontSize: "13.5px", margin: 0 }}
			>
				{children}
			</Text>
		</Section>
	);
}

/**
 * The receipt sentence about the invoice document (EA-7b, #7338). Attached: the фактура is in the
 * email. Not attached: no compliant фактура exists yet, so the receipt says the invoice follows
 * rather than sending Stripe's PDF in its place.
 */
export function invoiceSentence(invoiceAttached: boolean): string {
	return invoiceAttached
		? "Your invoice is attached as a PDF for your records."
		: "Your invoice is being issued and will follow. Once it is ready, you can download it from billing settings.";
}
