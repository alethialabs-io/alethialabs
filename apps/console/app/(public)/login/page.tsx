// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { AuthForm } from "@/components/auth/auth-form";
import { AuthShell } from "@/components/auth/auth-shell";
import { auth } from "@/lib/auth";
import { getOwner } from "@/lib/auth/owner";
import { safeNext } from "@/lib/auth/safe-next";

interface LoginPageProps {
	searchParams: Promise<{ next?: string }>;
}

/**
 * Whether this instance offers passkey sign-in: the passkey plugin is mounted on the auth server,
 * which the enterprise session-policy module does (EDN-E9-UI, #8656). Asked of the running server,
 * so the form never offers a button whose endpoints would answer 404.
 */
function passkeysOffered(): boolean {
	return (auth.options.plugins ?? []).some((plugin) => plugin.id === "passkey");
}

/** `/login`: the sign-in form, or `next` for someone already signed in. */
export default async function LoginPage({ searchParams }: LoginPageProps) {
	const { next } = await searchParams;

	// Already signed in (validated — a stale/expired cookie resolves to null and falls
	// through to the form) → honor `next`, else land in the console.
	if (await getOwner()) redirect(safeNext(next) ?? "/dashboard");

	// Carry intent onto the "create an account" switch link.
	// The address is NOT carried: it would reach logs, analytics and `Referer` headers. The form hands
	// it over in this tab's sessionStorage (components/auth/prefill-email.ts).
	const qs = new URLSearchParams();
	if (next) qs.set("next", next);
	const switchHref = qs.toString() ? `/signup?${qs.toString()}` : "/signup";
	const t = await getTranslations("auth.pages");

	return (
		<AuthShell
			switchPrompt={t("loginSwitchPrompt")}
			switchHref={switchHref}
			switchLabel={t("loginSwitchLabel")}
		>
			<AuthForm mode="login" passkeys={passkeysOffered()} />
		</AuthShell>
	);
}
