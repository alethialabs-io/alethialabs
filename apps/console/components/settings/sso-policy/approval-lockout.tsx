"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO APPROVING AN AGENT'S `sso_policy` REQUEST WOULD LOCK OUT (#8650 Q7). Approving runs the same
// switch as the console's "Turn on…", as the approver, so the approver is shown the same list the
// console's confirmation shows (`LockoutList`), read the same way (`rpc.ssoEnforcement.state`). Only
// for a request to turn enforcement ON while it is off: turning it off cannot lock anyone out.

import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type { AccessChangeJson } from "@/lib/db/schema/access-change";
import { useSsoProvidersQuery } from "@/lib/query/use-sso-query";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { LockoutList } from "./lockout-list";
import { providerLabelOf } from "./sso-policy-copy";

/** Whether an access change asks for enforced single sign-on to be turned ON. */
export function asksToEnforceSso(feature: string, change: AccessChangeJson): boolean {
	if (feature !== "sso_policy") return false;
	if (typeof change !== "object" || change === null || Array.isArray(change)) return false;
	return change.enforced === true;
}

/** The lock-out list under an `sso_policy` request that would turn enforcement on. */
export function ApprovalLockout() {
	const read = useQuery(orpc.ssoEnforcement.state.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const { data: providers = [] } = useSsoProvidersQuery();
	const t = useTranslations("access.ssoPolicy.approval");
	const locale = useLocale();
	const orgName = useWorkspaceStore((s) => s.organizations.find((o) => o.id === s.activeOrgId)?.name) ?? t("thisOrg");

	const state = read.data;
	// Already on: approving changes nothing, and nobody is newly locked out. Not told who would be
	// (no `member:manage_members`): say nothing rather than "nobody".
	if (state && (state.enforced || state.wouldLockOut === null)) return null;
	return (
		<section aria-label={t("title")} className="space-y-2" data-slot="access-change-sso-lockout">
			<SectionHeading level={3} title={t("title")} />
			{state?.wouldLockOut ? (
				<LockoutList
					lockout={state.wouldLockOut}
					orgName={orgName}
					providerLabel={providerLabelOf(providers.filter((p) => p.domainVerified).map((p) => p.providerId), locale)}
					domains={state.verifiedDomains}
				/>
			) : read.isError ? (
				<RegionError
					title={t("loadFailedTitle")}
					description={t("loadFailedDescription")}
					onRetry={() => void read.refetch()}
				/>
			) : (
				<div className="space-y-2" data-state="loading">
					<Skeleton className="h-4 w-56" />
					<Skeleton className="h-24 w-full" />
				</div>
			)}
		</section>
	);
}
