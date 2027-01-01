// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Preview environments address while the page is not offered (`previewsOffered()`): the generic
// "no page at this address", inside the shell. The page's `notFound()` used to land in the PROJECT's
// boundary, which says "This project doesn't exist" about a project that plainly does (#10761 look).
// This segment's own boundary catches it first and names the PAGE as what is missing. The breadcrumb
// names no "Preview" crumb for the address either (`components/shell/breadcrumb-trail.ts`).
//
// The signed-off 404 form (spec §4, #7875): `[ 404 ]`, "Nothing here.", the reason line, the way out.

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { ErrorState } from "@repo/ui/error-state";

/** The 404 for the Preview environments page while it is not offered: no page here, not no project. */
export default function PreviewSettingsNotFound() {
	const t = useTranslations("shell.errors");
	return (
		<ErrorState
			code="404"
			codeVariant="bracketed"
			title={t("nothingHere")}
			description={t("noPage")}
			actions={
				// An `<a href>` announced as a link, as on every other 404 boundary (#5444).
				<Button size="sm" nativeButton={false} render={<Link href="/" />}>
					{t("goHome")}
				</Button>
			}
		/>
	);
}
