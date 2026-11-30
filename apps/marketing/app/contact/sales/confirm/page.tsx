// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { SiteShell } from "@repo/brand/site-shell";
import { Wrap } from "@repo/brand/site-primitives";
import { ConfirmRequest } from "@/components/contact-sales/confirm-request";

export const metadata: Metadata = {
	title: "Confirm your request",
	description: "Confirm a request to Alethia sales.",
	robots: { index: false, follow: false },
};

/**
 * The page a contact-sales confirmation email opens (#8257). The console's `ENTERPRISE_LEAD_CONFIRM_URL`
 * names it; the link carries its token in the fragment, which only this page's script reads.
 */
export default function ContactSalesConfirmRoute() {
	return (
		<SiteShell>
			<section style={{ position: "relative", overflow: "hidden", borderBottom: "1px solid var(--border)" }}>
				<div className="ah-grid-bg" />
				<Wrap style={{ position: "relative", paddingBlock: "96px 120px" }}>
					<div style={{ maxWidth: 520, marginInline: "auto" }}>
						<ConfirmRequest />
					</div>
				</Wrap>
			</section>
		</SiteShell>
	);
}
