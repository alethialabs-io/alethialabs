// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CONTACT_SALES_METADATA, ContactSalesPage } from "@/components/contact-sales/contact-sales-page";

export const metadata = CONTACT_SALES_METADATA;

// The Turnstile site key is read from the running server's environment, not baked in at build time.
export const dynamic = "force-dynamic";

/**
 * "Talk to sales": the site's one Enterprise form (#8257). It posts to the console's public intake, and
 * the request reaches sales only once its emailed link is opened (`/contact/sales/confirm`). The console
 * links here from its upgrade and SSO screens.
 */
export default function ContactSalesRoute() {
	return <ContactSalesPage />;
}
