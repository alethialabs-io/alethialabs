// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// No "use client": presentational, rendered by the create page in place of the form when the
// viewer's role may not create projects (lib/projects/create-access.ts).

import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Lock } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

/**
 * "You can't create projects in {org}": asked when the page loads, so nobody fills in a form they
 * cannot submit. Names the owners and admins who can create one or change the role, and leads back
 * to the organization's projects.
 */
export function CreateForbidden({
	orgSlug,
	orgName,
	admins,
}: {
	orgSlug: string;
	orgName: string;
	admins: readonly string[];
}) {
	const t = useTranslations("projects.create.forbidden");
	const locale = useLocale();
	const names = admins.length > 0 ? new Intl.ListFormat(locale, { type: "conjunction" }).format(admins) : "";
	return (
		<EmptyState
			className="rounded-md border"
			level={2}
			icon={<Lock />}
			title={orgName ? t("title", { org: orgName }) : t("titleNoName")}
			description={names ? t("bodyNamed", { names }) : t("body")}
			action={
				<Button size="sm" variant="outline" nativeButton={false} render={<Link href={`/${orgSlug}`} />}>
					{t("back")}
				</Button>
			}
		/>
	);
}
