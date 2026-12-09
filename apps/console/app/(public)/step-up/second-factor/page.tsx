// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { AuthShell } from "@/components/auth/auth-shell";
import { StepUpSecondFactor } from "@/components/account/security/step-up/step-up-screens";
import { ViewerProvider } from "@/components/providers/viewer-provider";
import { readSecondFactorStatus } from "@/lib/rpc/procedures/sign-in-policy";
import { orgHref, PERSONAL_ORG_SLUG } from "@/lib/routing";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { resolveStepUp } from "./step-up-read";

/** The tab title and link preview, in the visitor's language. */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("auth.meta.secondFactor");
	return pageMetadata({ title: t("title"), description: t("description") });
}

interface StepUpSecondFactorPageProps {
	searchParams: Promise<{ org?: string; next?: string }>;
}

/**
 * `/step-up/second-factor?org=&next=` — where the sign-in policy gate sends a session that must prove
 * a second factor the person already holds (lib/auth/step-up.ts `STEP_UP_PATHS.second_factor`,
 * EDN-E9-UI #8656). Under `(public)` and reading the session itself, as `/step-up/sso` does: the gate
 * runs inside every private route, so a gated route behind it would redirect to itself.
 *
 * What is offered is what the person holds and the policy accepts: the passkey button with a passkey,
 * the code form with a confirmed app unless only passkeys count. The IdP-MFA sentence shows only for
 * a session that signed in through single sign-on where the organization asks the provider for MFA.
 */
export default async function StepUpSecondFactorPage({ searchParams }: StepUpSecondFactorPageProps) {
	const context = await resolveStepUp("second_factor", await searchParams);
	const status = await readSecondFactorStatus();
	const ssoWithoutMfa =
		context.policy.requireIdpMfaClaim && context.signedInVia.method === "sso"
			? (context.signedInVia.ssoProviderId ?? (await getTranslations("auth.meta"))("yourIdentityProvider"))
			: null;
	return (
		<ViewerProvider viewer={context.viewer}>
			<AuthShell>
				<StepUpSecondFactor
					org={{ id: context.org.id, name: context.org.name }}
					message={context.stepUp.message}
					back={context.back}
					personalHref={orgHref(PERSONAL_ORG_SLUG)}
					factors={{
						passkey: status.passkey,
						app: status.totp?.verified === true,
						locked: status.totp?.locked === true,
					}}
					passkeyOnly={context.policy.passkeyOnly}
					ssoWithoutMfa={ssoWithoutMfa}
				/>
			</AuthShell>
		</ViewerProvider>
	);
}
