"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Delivery addresses" (EDN-E8-UI, #8655): one card under the destinations, read from
// `bootstrap.egress` (lib/validations/audit-stream.ts `readEgressIps`). Only the hosted service
// publishes a set, and a malformed list publishes nothing; until one is published the card says so
// with a StatusBadge rather than hiding. The "30 days ahead" promise is the docs page's
// (guides/access/audit-streaming.mdx), which owns it.

import { StatusBadge } from "@repo/ui/status-badge";
import { CopyButton } from "@repo/ui/copy-button";
import { useTranslations } from "next-intl";
import type { AuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import { ALLOW_LISTING_DOCS } from "./audit-stream-copy";

/** The delivery-address card for this instance. */
export function EgressCard({ bootstrap }: { bootstrap: AuditStreamBootstrap }) {
	const { egress, instance, privateDestinationsAllowed } = bootstrap;
	const t = useTranslations("access.audit.egress");
	return (
		<div
			data-slot="audit-stream-egress"
			className="space-y-2 rounded-lg border border-border bg-surface px-4 py-3 text-ui-sm text-text-secondary"
		>
			<div className="flex flex-wrap items-center gap-2">
				<span className="font-medium text-text-primary">{t("title")}</span>
				{instance === "hosted" ? (
					<StatusBadge
						status={egress.published ? "published" : "not_published"}
						tier={egress.published ? "active" : "idle"}
						label={egress.published ? t("published") : t("notPublished")}
					/>
				) : null}
			</div>
			{instance !== "hosted" ? (
				<>
					<p>{t("ownNetwork")}</p>
					{privateDestinationsAllowed ? (
						<p>{t("privateAllowed")}</p>
					) : null}
				</>
			) : egress.published ? (
				<>
					<p>{t("onlyThese")}</p>
					<ul className="flex flex-wrap gap-x-4 gap-y-1">
						{egress.addresses.map((address) => (
							<li key={address} className="flex items-center gap-1.5">
								<code className="font-mono text-text-primary">{address}</code>
								<CopyButton text={address} />
							</li>
						))}
					</ul>
					<div className="flex flex-wrap items-center gap-3">
						<span className="flex items-center gap-1.5">
							{t("copyAll")}
							<CopyButton text={egress.addresses.join("\n")} />
						</span>
						<a href={ALLOW_LISTING_DOCS} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-text-primary">
							{t("guide")}
						</a>
					</div>
				</>
			) : (
				<p>{t("notYet")}</p>
			)}
		</div>
	);
}
