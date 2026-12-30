// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { Lock } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Notice } from "@repo/ui/notice";

/**
 * The page for a viewer whose role cannot create projects: drawn instead of the form, so nobody
 * fills one in for a refusal. It names who can create one or change the role, when anyone can.
 */
export function CreateForbidden({
	orgSlug,
	orgName,
	creators,
}: {
	orgSlug: string;
	orgName: string;
	creators: readonly string[];
}) {
	const t = useTranslations("projects.create.blocked");
	const names = creators.join(t("namesJoiner"));
	return (
		<EmptyState
			className="border border-border"
			icon={<Lock aria-hidden="true" />}
			title={orgName === "" ? t("forbiddenTitlePersonal") : t("forbiddenTitle", { org: orgName })}
			description={
				creators.length === 0 ? t("forbiddenNoOne") : t("forbiddenWho", { names, count: creators.length })
			}
			action={
				<Button variant="outline" size="sm" nativeButton={false} render={<Link href={`/${orgSlug}`} />}>
					{t("backToProjects")}
				</Button>
			}
		/>
	);
}

/**
 * Above the form while the organization is read-only (a lapsed plan): the fact, its effect, and
 * the one place it is fixed. The form below stays readable and cannot be submitted.
 */
export function CreateReadOnlyNotice({ orgSlug, orgName }: { orgSlug: string; orgName: string }) {
	const t = useTranslations("projects.create.blocked");
	const router = useRouter();
	return (
		<Notice
			tone="problem"
			action={{ label: t("openBilling"), onSelect: () => router.push(`/${orgSlug}/~/settings/billing`) }}
		>
			{t("readOnly", { org: orgName })}
		</Notice>
	);
}
