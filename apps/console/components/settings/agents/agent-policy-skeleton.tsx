// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { PageToolbarSkeleton } from "@repo/ui/page-toolbar";
import { Skeleton } from "@repo/ui/skeleton";
import { SettingsSection } from "@/components/settings/settings-ui";

/** One switch row's placeholder: a title and a sentence on the left, the switch on the right. */
function SwitchRowSkeleton() {
	return (
		<div className="flex items-start justify-between gap-6 p-4">
			<div className="flex min-w-0 flex-1 flex-col gap-2">
				<Skeleton className="h-3.5 w-56" />
				<Skeleton className="h-3 w-4/5 max-w-[72ch]" />
			</div>
			<Skeleton className="h-5 w-9 rounded-full" />
		</div>
	);
}

/**
 * The agent policy page's pending render, in the page's own shape (design 2026-12-31): the toolbar's
 * description line, then Agent access with its two switch rows and Approvals with the request
 * lifetime. The section names are real text; only what the read decides is a placeholder.
 */
export function AgentPolicySkeleton() {
	const t = useTranslations("agent.policy");
	return (
		<div aria-busy="true" aria-label={t("loading")} data-skeleton="agent-policy">
			<PageToolbarSkeleton className="mb-6" />
			<SettingsSection title={t("accessHeading")}>
				<div className="divide-y divide-border rounded-sm border border-border bg-surface">
					<SwitchRowSkeleton />
					<SwitchRowSkeleton />
				</div>
			</SettingsSection>
			<SettingsSection title={t("approvalsHeading")}>
				<div className="flex flex-col gap-2.5 rounded-sm border border-border bg-surface p-4">
					<Skeleton className="h-3.5 w-56" />
					<Skeleton className="h-8 w-[420px] max-w-full" />
				</div>
			</SettingsSection>
		</div>
	);
}
