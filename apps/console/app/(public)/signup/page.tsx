// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { AuthForm } from "@/components/auth/auth-form";
import { AuthShell } from "@/components/auth/auth-shell";
import { getOwner } from "@/lib/auth/owner";
import { safeNext } from "@/lib/auth/safe-next";
import { releaseEmailsConfig } from "@/lib/release-emails/config";

interface SignUpPageProps {
	searchParams: Promise<{ next?: string }>;
}

/** `/signup`: the sign-up form, or `next` for someone already signed in. */
export default async function SignUpPage({ searchParams }: SignUpPageProps) {
	const { next } = await searchParams;

	// Already signed in → there's nothing to create; honor `next`, else the console.
	// New accounts created here are routed onward to the /onboarding flow.
	if (await getOwner()) redirect(safeNext(next) ?? "/dashboard");

	// Carry intent onto the "sign in" switch link.
	// The address is NOT carried: it would reach logs, analytics and `Referer` headers. The form hands
	// it over in this tab's sessionStorage (components/auth/prefill-email.ts).
	const qs = new URLSearchParams();
	if (next) qs.set("next", next);
	const switchHref = qs.toString() ? `/login?${qs.toString()}` : "/login";
	const t = await getTranslations("auth.pages");

	return (
		<AuthShell
			switchPrompt={t("signupSwitchPrompt")}
			switchHref={switchHref}
			switchLabel={t("signupSwitchLabel")}
		>
			<AuthForm mode="signup" />
			{/* The account holder's chance to object when their address is collected (EU soft opt-in):
			    release emails are on by default for accounts (lib/release-emails/auto-subscribe.ts).
			    Shown only where release emails are offered. */}
			{releaseEmailsConfig() ? (
				<p className="mt-4 text-center text-ui-sm text-text-tertiary">{t("releaseEmailsNotice")}</p>
			) : null}
		</AuthShell>
	);
}
