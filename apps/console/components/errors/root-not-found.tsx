// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { ErrorState } from "@repo/ui/error-state";

/**
 * The app-wide 404 (`app/not-found.tsx`) as it renders once the request's session has been read.
 * The signed-off 404 form (spec §4, #7875): `[ 404 ]` in the mark's brackets, "Nothing here.", a
 * reason line saying what is missing, and the ways out. The code's text stays the bare "404" — the
 * e2e navigation-shell spec finds every 404 by that exact text — and this reason line is this page's
 * own, which that spec uses to tell it from the org one. The bracketed code replaces the mark: it IS
 * the mark, with the code where the dot was.
 *
 * "Sign in" is offered only to someone who is not signed in (first-run design 2026-12-29, system
 * Δ1). Offered to a signed-in person who mistyped a URL, it read as "you were signed out".
 */
export function RootNotFoundView({ signedIn }: { signedIn: boolean }) {
	const t = useTranslations("shell.errors");
	return (
		<ErrorState
			fullPage
			code="404"
			codeVariant="bracketed"
			title={t("nothingHere")}
			description={t("noPage")}
			actions={
				<>
					<Button size="sm" nativeButton={false} render={<Link href="/" />}>
						{t("goHome")}
					</Button>
					{signedIn ? null : (
						<Button size="sm" variant="outline" nativeButton={false} render={<Link href="/login" />}>
							{t("signIn")}
						</Button>
					)}
				</>
			}
		/>
	);
}
