// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { redirect } from "next/navigation";
import type React from "react";
import { AdoptProfileLocale } from "@/components/i18n/adopt-profile-locale";
import { ViewerProvider } from "@/components/providers/viewer-provider";
import { getViewer } from "@/lib/auth/owner";
import { hasAcceptedCurrentDocuments } from "@/lib/billing/eligibility";
import { profileLocaleToAdopt } from "@/lib/i18n/profile-locale";

// Every route under (private) is behind authentication — crawlers only ever reach a login
// redirect, so the whole group is marked noindex. Per-page titles + OpenGraph still apply
// (Next merges metadata down the tree; pages never set `robots`, so they inherit this), which
// keeps internal link unfurls working without exposing the app to search indexing.
export const metadata: Metadata = {
	robots: { index: false, follow: false },
};

/**
 * The route the acceptance gate sends people to. Inside (private) — it needs the session — and
 * therefore EXCLUDED from the gate itself, or the redirect loops forever.
 */
const ACCEPTANCE_ROUTE = "/accept-terms";

export default async function PrivateLayout({
	children,
}: {
	children: React.ReactNode;
}) {
	// The clickwrap gate: no use of the product before the current Terms are accepted (#2372).
	//
	// It lives HERE, in the layout every private route renders through, rather than being added to
	// each entry point. "Before first use" is a property of the whole app, and a per-route check is
	// a list that the next route forgets to join — which is how a gate ends up covering the dashboard
	// and not the thing someone linked to directly.
	//
	// It is deliberately NOT in middleware: middleware runs on the edge with no database, so the
	// only thing it could check is a cookie — and a cookie asserting "terms accepted" is a claim by
	// the client about a legal fact, which is exactly what must not be trusted here.
	//
	// Unauthenticated requests fall through untouched; the page-level guards already redirect those
	// to /login, and duplicating that here would race them.
	const viewer = await getViewer();
	if (viewer && !(await hasAcceptedCurrentDocuments(viewer.id))) {
		redirect(ACCEPTANCE_ROUTE);
	}
	// The same session, handed to the client as the seed `useViewer()` renders with until it has
	// hydrated — so the shell's avatar, name and email are the SERVER's answer on both sides of
	// hydration, whenever the browser's own session fetch happens to resolve (#5382).
	//
	// The interface language stored on the profile, when this browser has not chosen one itself: a
	// choice made on another browser follows the user here (lib/i18n/profile-locale.ts).
	const storedLocale = viewer ? await profileLocaleToAdopt(viewer.id) : null;
	return (
		<ViewerProvider viewer={viewer}>
			{storedLocale ? <AdoptProfileLocale locale={storedLocale} /> : null}
			{children}
		</ViewerProvider>
	);
}
