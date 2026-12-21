// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { AuthShell } from "@/components/auth/auth-shell";
import { StepUpEnrol } from "@/components/account/security/step-up/step-up-screens";
import { ViewerProvider } from "@/components/providers/viewer-provider";
import { readSecondFactorStatus } from "@/lib/rpc/procedures/sign-in-policy";
import { orgHref, PERSONAL_ORG_SLUG } from "@/lib/routing";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { resolveStepUp } from "../second-factor/step-up-read";

/** The tab title and link preview, in the visitor's language. */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("auth.meta.enrol");
	return pageMetadata({ title: t("title"), description: t("description") });
}

interface StepUpEnrolPageProps {
	searchParams: Promise<{ org?: string; next?: string }>;
}

/**
 * `/step-up/enrol?org=&next=` — where the sign-in policy gate sends a session whose person holds no
 * factor the policy accepts (lib/auth/step-up.ts `STEP_UP_PATHS.enrol_second_factor`, EDN-E9-UI
 * #8656). Any factor: a passkey or an authenticator app. Passkeys only: a passkey, and the app the
 * person may hold is said not to count here. Reads the session itself, never `currentActor()`.
 */
export default async function StepUpEnrolPage({ searchParams }: StepUpEnrolPageProps) {
	const context = await resolveStepUp("enrol_second_factor", await searchParams);
	const status = await readSecondFactorStatus();
	return (
		<ViewerProvider viewer={context.viewer}>
			<AuthShell>
				<StepUpEnrol
					org={{ id: context.org.id, name: context.org.name }}
					message={context.stepUp.message}
					back={context.back}
					personalHref={orgHref(PERSONAL_ORG_SLUG)}
					email={context.viewer.email}
					passkeyOnly={context.policy.passkeyOnly}
					holdsApp={status.totp?.verified === true}
					appLocked={status.totp?.locked === true}
				/>
			</AuthShell>
		</ViewerProvider>
	);
}
