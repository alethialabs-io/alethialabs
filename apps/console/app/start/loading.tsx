// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { MarkLoader } from "@repo/brand/loader";
import { useTranslations } from "next-intl";
import { AuthShell } from "@/components/auth/auth-shell";

/**
 * `/start` while it asks Stripe for a Checkout session: "Opening checkout", a wait of a second or two.
 * `/start` itself never renders; it always redirects (to Checkout, the terms, or the console).
 * Synchronous, as every `loading.tsx` must be.
 */
export default function StartLoading() {
	const t = useTranslations("checkout.startPro");
	return (
		<AuthShell>
			<MarkLoader size="region" label={t("opening")} className="py-12" />
		</AuthShell>
	);
}
