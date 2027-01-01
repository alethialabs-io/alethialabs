"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE SSO PAGE WHILE IT LOADS, under its real headings (org settings design 2026-12-31, Δ5). The page
// is five sections; the old skeleton drew two as bars, so the page jumped as the other three arrived.
// This draws every section the page will draw, each under the heading it will have — written, not a
// bar, because the headings are known before any read answers — over a body the shape of its own:
//
//   Sign-in requirements · three settings rows
//   Identity providers   · the table: a header row and one row (most organizations have one)
//   Enforcement          · one settings row
//   Group mapping        · two rows
//   SCIM provisioning    · one row
//
// Synchronous (CON-M4): the plan comes from the workspace store the org layout loads, as every people
// & access route's loading form does. Without `sso` the page is sign-in requirements and the upsell,
// so that is what is drawn; the personal workspace has only the identity providers.

import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import { DATA_TABLE_FRAME } from "@/components/skeletons/data-table-skeleton";
import { useEntitlement } from "@/components/settings/enterprise-gate";
import { PERSONAL_ORG_SLUG } from "@/lib/routing";

/** A card of `rows` settings rows: a title bar, a sentence bar, and a button-sized bar. */
function RowsCard({ rows }: { rows: number }) {
	return (
		<div aria-hidden className="divide-y divide-border rounded-lg border border-border bg-surface shadow-sm">
			{Array.from({ length: rows }, (_, i) => (
				<div key={i} className="flex items-start gap-3 px-4 py-3.5">
					<div className="min-w-0 flex-1 space-y-2">
						<Skeleton className="h-3.5 w-full max-w-[220px]" />
						<Skeleton className="h-3 w-full max-w-[480px]" />
					</div>
					<Skeleton className="h-7 w-[72px] shrink-0" />
				</div>
			))}
		</div>
	);
}

/** The provider table's frame: its header row and one row of bars, at the table's column widths. */
function ProvidersTable() {
	const widths = ["w-[150px]", "w-[70px]", "w-[200px]", "w-[110px]", "w-5"];
	return (
		<div aria-hidden className={DATA_TABLE_FRAME}>
			<div className="flex items-center gap-6 border-b border-border px-3 py-2.5">
				{widths.slice(0, 4).map((w) => (
					<Skeleton key={w} className="h-3 w-16" />
				))}
			</div>
			<div className="flex items-center gap-6 px-3 py-3">
				{widths.map((w, i) => (
					<Skeleton key={w} className={i === 4 ? `ml-auto h-3.5 ${w}` : `h-3.5 max-w-full ${w}`} />
				))}
			</div>
		</div>
	);
}

/** One section: its heading, as the page writes it, over `children`. */
function Section({ title, children, slot }: { title: string; children: ReactNode; slot: string }) {
	return (
		<section aria-label={title} className="space-y-3" data-slot={slot}>
			<SectionHeading title={title} />
			{children}
		</section>
	);
}

/** The SSO route's loading form: every section under its real heading. */
export function SsoSkeleton() {
	const t = useTranslations("access.ssoPage");
	const sso = useEntitlement("sso");
	const personal = useParams<{ org?: string }>()?.org === PERSONAL_ORG_SLUG;

	if (sso === false) {
		return (
			<SkeletonRoot className="space-y-8">
				{personal ? null : (
					<Section title={t("requirementsTitle")} slot="sso-requirements-skeleton">
						<RowsCard rows={3} />
					</Section>
				)}
				<Section title={t("singleSignOn")} slot="sso-upsell-skeleton">
					<Skeleton aria-hidden className="h-44 w-full rounded-lg" />
				</Section>
			</SkeletonRoot>
		);
	}

	return (
		<SkeletonRoot className="space-y-8">
			<p className="text-ui-sm text-text-secondary">{t("toolbar")}</p>
			{personal ? null : (
				<Section title={t("requirementsTitle")} slot="sso-requirements-skeleton">
					<RowsCard rows={3} />
				</Section>
			)}
			<Section title={t("identityProviders")} slot="sso-providers-skeleton">
				<ProvidersTable />
			</Section>
			{personal ? null : (
				<>
					<Section title={t("enforcement")} slot="sso-enforcement-skeleton">
						<RowsCard rows={1} />
					</Section>
					<Section title={t("groupMapping")} slot="sso-group-mapping-skeleton">
						<RowsCard rows={2} />
					</Section>
					<Section title={t("scim")} slot="sso-scim-skeleton">
						<RowsCard rows={1} />
					</Section>
				</>
			)}
		</SkeletonRoot>
	);
}
