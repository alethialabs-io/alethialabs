// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { PreviewRouteSkeleton } from "@/components/settings/preview/preview-route-skeleton";
import { previewsOffered } from "@/components/settings/preview/previews-offered";

/**
 * Instant skeleton for the project Preview environments settings page, in its final shape: the one
 * Preview environments section with its Save band, and no title (the breadcrumb names the page).
 * Synchronous (CON-M4): the Source row's layout comes from the cached linked git accounts, not from
 * awaiting a read — see `preview-route-skeleton`.
 *
 * Nothing while the page is not offered: the address answers "no page here", and a skeleton of the
 * hidden form first would draw the page it then says is not there.
 */
export default function PreviewSettingsLoading() {
	return previewsOffered() ? <PreviewRouteSkeleton /> : null;
}
