// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { MarkLoader } from "@repo/brand/loader";
import { useTranslations } from "next-intl";

/**
 * `/checkout/return` while it loads — the same picture the page shows while it asks Stripe for the
 * payment's status, inside the layout's card, so the screen does not change shape on the way.
 */
export default function CheckoutReturnLoading() {
	const t = useTranslations("checkout.return");
	return <MarkLoader size="region" label={t("checking")} />;
}
