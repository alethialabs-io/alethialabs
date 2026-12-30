// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { redirect } from "next/navigation";
import { getPendingAcceptance } from "@/app/server/actions/legal";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import { AuthCard, AuthShell } from "@/components/auth/auth-shell";
import { OnboardingForm } from "@/components/auth/onboarding-form";
import { completeOnboarding, resolveOnboarding } from "@/lib/auth/onboarding";
import { getViewer } from "@/lib/auth/owner";
import { safeNext } from "@/lib/auth/safe-next";
import { OnboardingStatus } from "./onboarding-status";

interface OnboardingPageProps {
	searchParams: Promise<{ next?: string }>;
}

/**
 * The `next` this page was given, when it is a real destination: same-origin (`safeNext`) and not
 * this page itself — `/onboarding?next=/onboarding` would otherwise redirect to itself forever.
 */
function requestedDestination(next: string | undefined): string | null {
	const requested = safeNext(next);
	if (!requested) return null;
	const path = requested.split("?")[0] ?? "";
	return path === "/onboarding" || path.startsWith("/onboarding/") ? null : requested;
}

/**
 * Post-signup onboarding (WIZ-W6, #6929). WHERE SETUP STANDS IS DECIDED HERE, ON THE SERVER, before
 * anything renders (`resolveOnboarding`):
 *
 *  - finished before → the `next` it was given, else `/dashboard`;
 *  - not marked finished but the org already has a live plan (the trial started and the completion
 *    write was lost) → finished now, then the destination. The form is never shown again for it;
 *  - a payment still being confirmed, a state nobody could read, or an org that could not be
 *    provisioned → a card that says so, with a retry and the support address, and no form;
 *  - otherwise → the form: the provisioned name, its address and the terms box. Every org starts on
 *    Hobby; the plan and the payer facts are asked at purchase time (first-run design 2026-12-29).
 *
 * The destination after the form is `/{slug}/~/new` unless a `next` was given.
 */
export default async function OnboardingPage({ searchParams }: OnboardingPageProps) {
	const viewer = await getViewer();
	if (!viewer) redirect("/login");

	const { next } = await searchParams;
	const requested = requestedDestination(next);
	const retryHref = requested ? `/onboarding?next=${encodeURIComponent(requested)}` : "/onboarding";

	const state = await resolveOnboarding(viewer.id);
	if (state.kind === "complete") redirect(requested ?? "/dashboard");
	if (state.kind === "settled") {
		await completeOnboarding(viewer.id);
		redirect(requested ?? `/${state.org.slug}/~/new`);
	}
	if (state.kind !== "not-started") {
		return <OnboardingStatus kind={state.kind} retryHref={retryHref} />;
	}
	const org = state.org;

	// The session is scoped to the org being set up here, on the server. Idempotent: it writes the
	// same value on every load.
	await setActiveOrganization(org.id);
	const pending = await getPendingAcceptance();

	return (
		<AuthShell>
			<AuthCard>
				<OnboardingForm
					org={org}
					viewerId={viewer.id}
					terms={pending.satisfied ? [] : pending.documents}
					destination={requested}
				/>
			</AuthCard>
		</AuthShell>
	);
}
