// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { redirect } from "next/navigation";
import { AuthShell } from "@/components/auth/auth-shell";
import { StepUpSso } from "@/components/auth/step-up-sso";
import { ViewerProvider } from "@/components/providers/viewer-provider";
import { getViewer } from "@/lib/auth/owner";
import { safeNext } from "@/lib/auth/safe-next";
import { stepUpHref } from "@/lib/auth/step-up";
import { orgHref, PERSONAL_ORG_SLUG } from "@/lib/routing";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { readStepUpSso } from "./step-up-sso-read";

/** The tab title and link preview, in the visitor's language. */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("auth.meta.stepUpSso");
	return pageMetadata({ title: t("title"), description: t("description") });
}

interface StepUpSsoPageProps {
	searchParams: Promise<{ org?: string; next?: string; error?: string; provider?: string }>;
}

/**
 * `/step-up/sso?org=&next=` — where the sign-in policy gate sends a session that must sign in
 * through the organization's identity provider (lib/auth/step-up.ts `STEP_UP_PATHS.sso`, EDN-E5-UI
 * #8650).
 *
 * Under `(public)`, and it does its own session check, exactly as `/accept-terms` does: the gate runs
 * inside every private route, so a gated route behind it would redirect to itself. For the same
 * reason the viewer and the organization are read directly (`step-up-sso-read.ts`), never through
 * `currentActor()`. Signed out: sign in first, then come back here. Not an active member of `org`
 * (or no such organization): the personal workspace, which no policy gates, and nothing about the
 * organization is said.
 */
export default async function StepUpSsoPage({ searchParams }: StepUpSsoPageProps) {
	const { org, next, error, provider } = await searchParams;
	const back = safeNext(next);
	const viewer = await getViewer();
	if (!viewer) {
		const here = org ? stepUpHref("sso", org, back) : null;
		redirect(here ? `/login?${new URLSearchParams({ next: here }).toString()}` : "/login");
	}
	const context = org ? await readStepUpSso(viewer.id, viewer.email, org) : null;
	if (!context) redirect(orgHref(PERSONAL_ORG_SLUG));

	return (
		<ViewerProvider viewer={viewer}>
			<AuthShell>
				<StepUpSso
					org={{ id: context.org.id, name: context.org.name }}
					email={viewer.email}
					owner={context.owner}
					providers={context.providers}
					next={back}
					fallback={orgHref(context.org.slug)}
					failed={error ? { providerId: provider ?? null } : null}
					personalHref={orgHref(PERSONAL_ORG_SLUG)}
				/>
			</AuthShell>
		</ViewerProvider>
	);
}
