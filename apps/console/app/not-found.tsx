// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { RootNotFoundView } from "@/components/errors/root-not-found";
import { getOwner } from "@/lib/auth/owner";

/** The tab title, in the interface language. */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("shell.errors");
	return { title: t("notFoundTitle") };
}

/**
 * App-wide 404 for unmatched URLs and any unscoped notFound(). It reads the request's session so it
 * can leave "Sign in" out for someone who is signed in (see {@link RootNotFoundView}). A lookup that
 * fails reads as signed out (`getOwner` never throws), which offers Sign in: the old behaviour, and
 * never a wrong one for a person who really is signed out.
 */
export default async function NotFound() {
	const signedIn = (await getOwner()) !== null;
	return <RootNotFoundView signedIn={signedIn} />;
}
