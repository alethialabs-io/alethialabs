// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import { Button } from "@repo/ui/button";
import { AuthCard, AuthShell } from "@/components/auth/auth-shell";

/** The three states in which /onboarding shows a card instead of the form. */
export type OnboardingStatusKind = "no-org" | "unknown" | "in-flight";

/** The keys of one card's copy in the `onboarding.status` catalogue. */
type CardSection = "noOrg" | "unknown" | "inFlight";

/** What each card says, as catalogue keys: what happened, and what the person can do about it. */
const COPY: Record<
	OnboardingStatusKind,
	{
		eyebrow: `${CardSection}.eyebrow`;
		heading: `${CardSection}.heading`;
		body: `${CardSection}.body`;
		retry: `${CardSection}.retry`;
	}
> = {
	"no-org": {
		eyebrow: "noOrg.eyebrow",
		heading: "noOrg.heading",
		body: "noOrg.body",
		retry: "noOrg.retry",
	},
	unknown: {
		eyebrow: "unknown.eyebrow",
		heading: "unknown.heading",
		body: "unknown.body",
		retry: "unknown.retry",
	},
	"in-flight": {
		eyebrow: "inFlight.eyebrow",
		heading: "inFlight.heading",
		body: "inFlight.body",
		retry: "inFlight.retry",
	},
};

/**
 * The card /onboarding renders when the server says the form must not be shown (WIZ-W6, A-10): the
 * org could not be provisioned, its state could not be read, or a payment is unconfirmed. Every card
 * says what happened, offers a retry that re-asks the server (a plain reload of this address), and
 * names the support address. None of them offers a payment or a trial.
 */
export function OnboardingStatus({ kind, retryHref }: { kind: OnboardingStatusKind; retryHref: string }) {
	const t = useTranslations("onboarding.status");
	const copy = COPY[kind];
	const support = LEGAL_ENTITY.supportEmail;
	return (
		<AuthShell>
			<AuthCard>
				<div className="flex flex-col gap-2.5">
					<p className="vx-eyebrow">{t(copy.eyebrow)}</p>
					<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
						{t(copy.heading)}
					</h1>
					<p className="text-ui-lg leading-[1.55] text-text-secondary">{t(copy.body)}</p>
				</div>
				<div className="mt-7 flex flex-col gap-3">
					<Button nativeButton={false} render={<a href={retryHref} />} className="h-[46px] w-full text-sm">
						{t(copy.retry)}
					</Button>
					<p className="text-center text-ui-sm text-text-tertiary">
						{t("stillStuck")}{" "}
						<a
							href={`mailto:${support}`}
							className="underline underline-offset-4 hover:text-text-primary focus-visible:text-text-primary"
						>
							{support}
						</a>
					</p>
				</div>
			</AuthCard>
		</AuthShell>
	);
}
