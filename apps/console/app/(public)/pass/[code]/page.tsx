// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { AuthShell } from "@/components/auth/auth-shell";
import { loadRedeemView } from "@/components/gifts/redeem/load-redeem-view";
import { RedeemScreen } from "@/components/gifts/redeem/redeem-screen";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The link's state, the session and the person's organizations are read on every request. */
export const dynamic = "force-dynamic";

export const metadata = pageMetadata({
	title: "Guest pass",
	description: "Start 14 days of Alethia Pro with a guest pass.",
});

interface PassPageProps {
	params: Promise<{ code: string }>;
}

/**
 * A guest-pass link (#8003, gift-design SPEC §3): what it gives, the way in for a visitor, the choice of
 * organization for an eligible signed-in person, and the screen for every state that ends the flow. Nothing is
 * spent by opening it; `loadRedeemView` only reads.
 */
export default async function PassPage({ params }: PassPageProps) {
	const { code } = await params;
	const view = await loadRedeemView("pass", decodeURIComponent(code));
	return (
		<AuthShell cardWidth="wide">
			<RedeemScreen view={view} />
		</AuthShell>
	);
}
