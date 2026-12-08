"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTINGS › ACTIVITY › STREAMING (EDN-E8-UI, #8655): the organization's audit-log streaming
// destinations, as a section ABOVE the feed (Q6; no new nav entry), as the signed-off design draws it
// (management design/audit-streaming-2026-12-05).
//
// TWO READS. `auditStream.bootstrap` (`member:view`) says whether the plan includes streaming,
// whether the viewer may manage destinations, the limit, the instance's delivery addresses and the
// S3 trust values. `auditStream.destinations` (`member:manage_members`) is asked only when the
// bootstrap says the viewer may: a member who only views activity sees one line and no rows (Q7).
//
// BOUNDED, NOT PAGED. An organization holds at most `maxDestinations` (3) destinations, enforced on
// the one write (lib/audit-stream/destinations.ts) under a per-organization lock, so the list reads
// every row and has no pager and no count. At the limit "Add destination" stays visible, disabled with
// the reason.
//
// A LAPSED PLAN keeps streaming (Q20/Q36): its rows stay, with a notice; pause and delete stay live,
// and everything that starts or changes delivery is disabled with the server's own sentence.

import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { useQuery } from "@tanstack/react-query";
import { RadioTower } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useUpgradeSheet } from "@/components/org/upgrade-sheet-provider";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import { orpc } from "@/lib/rpc/client";
import type { AuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { AUDIT_STREAM_UPSELL } from "@/lib/validations/audit-stream-config";
import { AUDIT_STREAMING_DOCS, limitReason, MEMBER_LINE, SECTION_DESCRIPTION } from "./audit-stream-copy";
import { AuditStreamSkeleton } from "./audit-stream-skeleton";
import { DestinationRow } from "./destination-row";
import { DestinationSheet } from "./destination-sheet";
import { EgressCard } from "./egress-card";

/** The section's anchor, which the owners' state-change email can link to. */
const STREAMING_ANCHOR = "streaming";

/** The sheet the section has open: adding, or one destination. */
type SheetState = { mode: "add" } | { mode: "open"; destination: AuditStreamDestinationView } | null;

/** The Streaming section of Settings › Activity. */
export function AuditStreamSection({ orgSlug }: { orgSlug: string }) {
	const boot = useQuery(orpc.auditStream.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const canManage = boot.data?.canManage === true;
	const list = useQuery({
		...orpc.auditStream.destinations.queryOptions({ input: undefined, retry: retryUnlessRefused }),
		enabled: canManage,
	});

	// A viewer the bootstrap refuses (no `member:view`) is shown nothing here: the feed below is theirs.
	if (readRefusalOf(boot.error) === "forbidden") return null;

	return (
		<section id={STREAMING_ANCHOR} aria-label="Streaming" className="mb-8 space-y-3">
			{boot.isError && !boot.data ? (
				<>
					<SectionHeading title="Streaming" />
					<RegionError
						title="Couldn't load audit-log streaming"
						description="Something went wrong reading this organization's streaming settings."
						onRetry={() => void boot.refetch()}
					/>
				</>
			) : !boot.data ? (
				<AuditStreamSkeleton />
			) : !canManage ? (
				<>
					<SectionHeading title="Streaming" />
					<p className="text-ui-sm text-text-secondary">{MEMBER_LINE}</p>
				</>
			) : (
				<ManagedSection
					bootstrap={boot.data}
					destinations={list.data}
					failed={list.isError && !list.data}
					onRetry={() => void list.refetch()}
					updatedAt={list.dataUpdatedAt}
					orgSlug={orgSlug}
				/>
			)}
		</section>
	);
}

/** The props of {@link ManagedSection}. */
interface ManagedSectionProps {
	bootstrap: AuditStreamBootstrap;
	/** The destinations, or undefined while they load. */
	destinations: AuditStreamDestinationView[] | undefined;
	/** Whether the first read of the destinations failed. */
	failed: boolean;
	onRetry: () => void;
	/** When the destinations were read (epoch ms), the instant relative times are measured against. */
	updatedAt: number;
	orgSlug: string;
}

/** The section for a viewer who may manage destinations. */
function ManagedSection({ bootstrap, destinations, failed, onRetry, updatedAt, orgSlug }: ManagedSectionProps) {
	const [sheet, setSheet] = useState<SheetState>(null);
	const { openUpgrade } = useUpgradeSheet();
	const now = useMemo(() => (updatedAt > 0 ? new Date(updatedAt) : new Date()), [updatedAt]);

	const rows = destinations ?? [];
	const atLimit = rows.length >= bootstrap.maxDestinations;
	const addReason = !bootstrap.entitled ? AUDIT_STREAM_UPSELL : atLimit ? limitReason(bootstrap.maxDestinations) : null;
	// The header carries Add once there is something to add to, or a plan to add with.
	const showAdd = bootstrap.entitled || rows.length > 0;
	const addButton = showAdd ? (
		<DisabledReason reason={addReason}>
			<Button size="sm" onClick={() => setSheet({ mode: "add" })}>
				Add destination
			</Button>
		</DisabledReason>
	) : undefined;

	const heading = (
		<SectionHeading
			title="Streaming"
			description={rows.length > 0 ? SECTION_DESCRIPTION : undefined}
			actions={addButton}
		/>
	);

	let body: ReactNode;
	if (failed) {
		body = (
			<RegionError
				title="Couldn't load the destinations"
				description="Something went wrong reading where this organization's activity log is streamed."
				onRetry={onRetry}
			/>
		);
	} else if (destinations === undefined) {
		body = <AuditStreamSkeleton heading={false} />;
	} else if (rows.length === 0) {
		body = <NoDestinations bootstrap={bootstrap} onUpgrade={openUpgrade} />;
	} else {
		body = (
			<>
				{!bootstrap.entitled ? (
					<Alert>
						<AlertDescription>
							Your plan no longer includes audit-log streaming. These destinations keep streaming. You can pause or
							delete them; adding, editing, re-validating or resuming needs an Enterprise plan.{" "}
							<button type="button" onClick={openUpgrade} className="underline underline-offset-2">
								See Enterprise
							</button>
						</AlertDescription>
					</Alert>
				) : null}
				{atLimit && bootstrap.entitled ? (
					<p className="text-ui-sm text-text-secondary">{limitReason(bootstrap.maxDestinations)}</p>
				) : null}
				<ul aria-label="Streaming destinations" className="rounded-lg border border-border bg-surface shadow-sm">
					{rows.map((dest) => (
						<DestinationRow
							key={dest.id}
							destination={dest}
							entitled={bootstrap.entitled}
							orgSlug={orgSlug}
							now={now}
							onOpen={() => setSheet({ mode: "open", destination: dest })}
						/>
					))}
				</ul>
			</>
		);
	}

	const showEgress = !failed && destinations !== undefined && (rows.length > 0 || bootstrap.entitled);

	return (
		<>
			{heading}
			{body}
			{showEgress ? <EgressCard bootstrap={bootstrap} /> : null}
			<DestinationSheet
				open={sheet !== null}
				onOpenChange={(open) => {
					if (!open) setSheet(null);
				}}
				destination={sheet?.mode === "open" ? sheet.destination : null}
				bootstrap={bootstrap}
				readOnly={sheet?.mode === "open" && !bootstrap.entitled}
			/>
		</>
	);
}

/** The three empty states: community build, not entitled, and entitled with nothing added yet. */
function NoDestinations({ bootstrap, onUpgrade }: { bootstrap: AuditStreamBootstrap; onUpgrade: () => void }) {
	const howItWorks = (
		<a href={AUDIT_STREAMING_DOCS} target="_blank" rel="noreferrer" className="text-ui-sm underline underline-offset-2 hover:text-text-primary">
			How streaming works
		</a>
	);
	if (bootstrap.instance === "community") {
		return (
			<EmptyState
				className="bg-surface-sunken"
				icon={<RadioTower />}
				title="Audit-log streaming is part of Alethia Enterprise"
				description="This instance runs the community edition. Export the log as CSV instead, or ask your operator about an Enterprise licence."
				action={
					<a href="/docs/editions" target="_blank" rel="noreferrer" className="text-ui-sm underline underline-offset-2 hover:text-text-primary">
						Editions
					</a>
				}
			/>
		);
	}
	if (!bootstrap.entitled) {
		return (
			<EmptyState
				className="bg-surface-sunken"
				icon={<RadioTower />}
				title="Send the activity log to your SIEM or an S3 bucket"
				description={`Webhook, Splunk HEC, Datadog Logs or Amazon S3. Every event is delivered at least once, with a stable id. ${AUDIT_STREAM_UPSELL}`}
				action={
					<div className="flex flex-wrap items-center justify-center gap-3">
						<Button size="sm" variant="outline" onClick={onUpgrade}>
							See Enterprise
						</Button>
						{howItWorks}
					</div>
				}
			/>
		);
	}
	return (
		<EmptyState
			className="bg-surface-sunken"
			icon={<RadioTower />}
			title="No destinations"
			description={`Add up to ${bootstrap.maxDestinations}. Streaming starts when you save; events written before that are not sent. If a destination is down, events are kept and sent when it recovers.`}
			action={howItWorks}
		/>
	);
}
