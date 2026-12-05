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
import Link from "next/link";
import type { AuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import { ALLOW_LISTING_DOCS } from "./audit-stream-copy";

/** The delivery-address card for this instance. */
export function EgressCard({ bootstrap }: { bootstrap: AuditStreamBootstrap }) {
	const { egress, instance, privateDestinationsAllowed } = bootstrap;
	return (
		<div
			data-slot="audit-stream-egress"
			className="space-y-2 rounded-lg border border-border bg-surface px-4 py-3 text-ui-sm text-text-secondary"
		>
			<div className="flex flex-wrap items-center gap-2">
				<span className="font-medium text-text-primary">Delivery addresses</span>
				{instance === "hosted" ? (
					<StatusBadge
						status={egress.published ? "published" : "not_published"}
						tier={egress.published ? "active" : "idle"}
						label={egress.published ? "Published" : "Not yet published"}
					/>
				) : null}
			</div>
			{instance !== "hosted" ? (
				<>
					<p>This instance delivers from its own network. Ask its operator which addresses to allow.</p>
					{privateDestinationsAllowed ? (
						<p>This instance allows destinations on private addresses (set by its operator).</p>
					) : null}
				</>
			) : egress.published ? (
				<>
					<p>Deliveries come only from these. Allow them on your firewall. A change is announced 30 days ahead.</p>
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
							Copy all
							<CopyButton text={egress.addresses.join("\n")} />
						</span>
						<Link href={ALLOW_LISTING_DOCS} className="underline underline-offset-2 hover:text-text-primary">
							Allow-listing guide
						</Link>
					</div>
				</>
			) : (
				<p>
					Not yet published. Deliveries can come from addresses that change, so do not allow-list by IP yet: check the
					webhook signature, or use the Splunk token, Datadog key or S3 role instead.
				</p>
			)}
		</div>
	);
}
