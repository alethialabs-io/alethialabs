// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { AuthShell } from "@/components/auth/auth-shell";
import { StepUpReauthenticate } from "@/components/account/security/step-up/step-up-screens";
import { ViewerProvider } from "@/components/providers/viewer-provider";
import { orgHref, PERSONAL_ORG_SLUG } from "@/lib/routing";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { resolveStepUp } from "../second-factor/step-up-read";

/** The tab title and link preview, in the visitor's language. */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("auth.meta.reauthenticate");
	return pageMetadata({ title: t("title"), description: t("description") });
}

interface StepUpReauthenticatePageProps {
	searchParams: Promise<{ org?: string; next?: string }>;
}

/**
 * `/step-up/reauthenticate?org=&next=` — where the sign-in policy gate sends a session past the
 * organization's absolute lifetime or idle timeout (lib/auth/step-up.ts
 * `STEP_UP_PATHS.reauthenticate`, EDN-E9-UI #8656). Only a new session clears it, so the screen's one
 * action signs out and opens sign-in, which returns to `next`. The lifetime is checked before the
 * second factor, so after signing in again the person may be asked for a factor next.
 */
export default async function StepUpReauthenticatePage({ searchParams }: StepUpReauthenticatePageProps) {
	const context = await resolveStepUp("reauthenticate", await searchParams);
	const minutes =
		context.lifetime === "absolute"
			? context.policy.maxAgeMinutes
			: context.lifetime === "idle"
				? context.policy.idleMinutes
				: null;
	return (
		<ViewerProvider viewer={context.viewer}>
			<AuthShell>
				<StepUpReauthenticate
					org={{ id: context.org.id, name: context.org.name }}
					message={context.stepUp.message}
					back={context.back}
					next={context.next}
					personalHref={orgHref(PERSONAL_ORG_SLUG)}
					limit={context.lifetime && minutes !== null ? { kind: context.lifetime, minutes } : null}
				/>
			</AuthShell>
		</ViewerProvider>
	);
}
