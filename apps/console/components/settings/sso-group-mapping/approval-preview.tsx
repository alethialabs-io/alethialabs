"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT APPROVING AN AGENT'S GROUP-MAPPING REQUEST WOULD CHANGE (#8651 Q12). Approving runs the same
// write the console's own Save or Link runs, as the approver, so the approver is shown the same
// preview the console's own confirmation shows, read the same way:
//
//   - `set_source`: the source-switch warning (`rpc.ssoGroupMapping.sourceSwitchPreview`);
//   - `link_team`: who would be put on and taken off (`rpc.ssoGroupMapping.linkTeamPreview`), and —
//     when the people taken off are no longer the ones the agent previewed — that approving will be
//     refused as stale, before the approver clicks.
//
// Every other group-mapping change shows only the request's own lines.

import { Alert, AlertDescription } from "@repo/ui/alert";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import type { AccessChangeJson } from "@/lib/db/schema/access-change";
import type { IdpGroupSource } from "@/lib/db/schema/enterprise-identity";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { groupMappingSettingsSchema, linkTeamSchema } from "@/lib/validations/sso-group-mapping";
import { LinkPreviewLists } from "./link-preview-lists";
import { SourceSwitchWarning } from "./source-switch-warning";
import { switchDescription, switchNeedsConfirm } from "./group-mapping-copy";

/** The group-mapping changes whose approval shows a preview. */
const previewedChange = z.discriminatedUnion("action", [
	z.object({ action: z.literal("set_source"), ...groupMappingSettingsSchema.shape }),
	z.object({ action: z.literal("link_team"), ...linkTeamSchema.shape }),
]);

/** A previewed change, parsed. */
type PreviewedChange = z.output<typeof previewedChange>;

/** The change an access-change request carries, when it is one whose approval shows a preview. */
export function previewedGroupMappingChange(feature: string, change: AccessChangeJson): PreviewedChange | null {
	if (feature !== "group_mapping") return null;
	const parsed = previewedChange.safeParse(change);
	return parsed.success ? parsed.data : null;
}

/** The preview under a pending `group_mapping` request that sets the source or links a team. */
export function GroupMappingApprovalPreview({ change }: { change: PreviewedChange }) {
	return change.action === "set_source" ? (
		<SwitchPreview groupSource={change.groupSource} />
	) : (
		<LinkPreview teamId={change.teamId} source={change.source} confirmRemovals={change.confirmRemovals} />
	);
}

/** The loading shape both previews share. */
function Loading() {
	return (
		<div className="space-y-2" data-state="loading">
			<Skeleton className="h-4 w-56" />
			<Skeleton className="h-24 w-full" />
		</div>
	);
}

/** What switching the source would change. */
function SwitchPreview({ groupSource }: { groupSource: IdpGroupSource }) {
	const read = useQuery(
		orpc.ssoGroupMapping.sourceSwitchPreview.queryOptions({ input: { groupSource }, retry: retryUnlessRefused }),
	);
	return (
		<section aria-label="What switching the source changes" className="space-y-2" data-slot="access-change-group-source">
			<SectionHeading level={3} title="What switching the source changes" />
			{read.data ? (
				switchNeedsConfirm(read.data) ? (
					<>
						<p className="text-ui-sm text-text-secondary">{switchDescription(read.data)}</p>
						<SourceSwitchWarning preview={read.data} />
					</>
				) : (
					<p className="text-ui-sm text-text-secondary">Nobody&apos;s teams or role change.</p>
				)
			) : read.isError ? (
				<RegionError
					title="Couldn't work out what switching would change"
					description="Nothing was decided."
					onRetry={() => void read.refetch()}
				/>
			) : (
				<Loading />
			)}
		</section>
	);
}

/** Who linking the team would move, and whether the agent's preview is still the current one. */
function LinkPreview({
	teamId,
	source,
	confirmRemovals,
}: {
	teamId: string;
	source: Extract<PreviewedChange, { action: "link_team" }>["source"];
	confirmRemovals: readonly string[];
}) {
	const read = useQuery(
		orpc.ssoGroupMapping.linkTeamPreview.queryOptions({ input: { teamId, source }, retry: retryUnlessRefused }),
	);
	const data = read.data;
	const asked = new Set(confirmRemovals);
	const stale =
		data !== undefined &&
		(data.wouldRemove.length !== asked.size || data.wouldRemove.some((p) => !asked.has(p.userId)));
	return (
		<section aria-label="What linking the team changes" className="space-y-2" data-slot="access-change-team-link">
			<SectionHeading level={3} title="What linking the team changes" />
			{data ? (
				<>
					{data.alreadyLinked ? (
						<Alert>
							<AlertDescription>This team is already linked to a group. Approving will be refused.</AlertDescription>
						</Alert>
					) : stale ? (
						<Alert variant="destructive">
							<AlertDescription>
								The team&apos;s members changed since the agent previewed the link, so approving will be refused. Ask the
								agent to preview it again.
							</AlertDescription>
						</Alert>
					) : null}
					<LinkPreviewLists wouldAdd={data.wouldAdd} wouldRemove={data.wouldRemove} previousRemovals={asked} />
				</>
			) : read.isError ? (
				<RegionError
					title="Couldn't work out what linking would change"
					description="Nothing was decided."
					onRetry={() => void read.refetch()}
				/>
			) : (
				<Loading />
			)}
		</section>
	);
}
