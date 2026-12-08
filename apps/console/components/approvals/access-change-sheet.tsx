"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ACCESS CHANGE SHEET (EDN-P1, #8737): an agent asked to change an identity setting, and a person
// decides it here, over the approvals list, as they decide a plan in the approval sheet. It opens
// whenever the URL names a request (`?change=<id>`): a row of the waiting list above the approvals
// table, or the link the agent and the owners' notice carry. It reads the request by id
// (`approvals.accessChanges.get`), and re-reads when the window regains focus.
//
// WHAT THE APPROVER SEES: the setting, the change as the setting's write will receive it (every field,
// flattened), the digest prefix the agent was given, who asked and through what, and the note as
// untrusted text. Never a secret: the request path refuses a change that names one. A request to turn
// enforced SSO on also shows who it would lock out, as the console's own confirmation does (#8650).
//
// THE SERVER DECIDES. Approve runs the setting's own console write as the person who clicked, with
// their permissions and entitlement; the answer is the request as it then stands — Applied, or Not
// applied with the write's own reason.

import { formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from "@repo/ui/sheet";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import { Lock, X } from "lucide-react";
import { type RefObject, useRef, useState } from "react";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { decideAccessChangeRequest } from "@/lib/approvals/access-change/actions";
import type { AccessChangeItem } from "@/lib/approvals/access-change/read";
import type { AccessChangeSheet as AccessChangeSheetData } from "@/lib/approvals/access-change/rpc";
import {
	GroupMappingApprovalPreview,
	previewedGroupMappingChange,
} from "@/components/settings/sso-group-mapping/approval-preview";
import { ApprovalLockout, asksToEnforceSso } from "@/components/settings/sso-policy/approval-lockout";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { ACCESS_CHANGE_STATUS, changeLines } from "./access-change-vocabulary";
import { ApprovalCountdown } from "./approval-countdown";
import { RequesterMark } from "./approval-marks";
import { Fact } from "./approval-sections";
import { requestedThrough } from "./approval-vocabulary";

/** The only id shape the read accepts; anything else is "not available" without a request. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An access change request's status as a badge. */
function AccessChangeStatusBadge({ status }: { status: AccessChangeItem["status"] }) {
	const { label, tier } = ACCESS_CHANGE_STATUS[status];
	return <StatusBadge status={status} tier={tier} label={label} />;
}

/** The props of {@link AccessChangeSheet}. */
export interface AccessChangeSheetProps {
	/** The request the URL names, or null when the sheet is closed. */
	changeId: string | null;
	/** Closes the sheet (removes `?change=`). */
	onClose: () => void;
	/** Where focus returns on close: the row that opened the sheet, when one did. */
	returnFocus?: RefObject<HTMLElement | null>;
}

/** The access change decision sheet: a modal dialog on the right, labelled by its title. */
export function AccessChangeSheet({ changeId, onClose, returnFocus }: AccessChangeSheetProps) {
	const closeRef = useRef<HTMLButtonElement | null>(null);
	const open = changeId !== null;
	const valid = changeId !== null && UUID.test(changeId);
	const sheet = useQuery({
		...orpc.approvals.accessChanges.get.queryOptions({ input: { id: changeId ?? "" } }),
		enabled: valid,
		retry: retryUnlessRefused,
		refetchOnWindowFocus: true,
	});
	const refusal = readRefusalOf(sheet.error);
	const data = sheet.data;

	return (
		<Sheet open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
			<SheetContent
				side="right"
				showCloseButton={false}
				initialFocus={closeRef}
				finalFocus={returnFocus}
				data-testid="access-change-sheet"
				className="flex w-full flex-col gap-0 p-0 sm:max-w-[640px]"
			>
				{!valid || refusal === "not-found" || refusal === "forbidden" ? (
					<Frame title="Access change" closeRef={closeRef}>
						<EmptyState
							data-state="not-available"
							icon={<Lock />}
							level={3}
							title="This access change isn't available to you"
							description="Deciding access changes needs permission to manage members. Ask an owner of this organization."
							action={
								<Button variant="outline" size="sm" onClick={onClose}>
									Close
								</Button>
							}
						/>
					</Frame>
				) : sheet.isError && !data ? (
					<Frame title="Access change" closeRef={closeRef}>
						<RegionError
							title="Couldn't load this access change"
							description="Something went wrong on our side. Nothing was decided. Try again in a moment."
							onRetry={() => void sheet.refetch()}
						/>
					</Frame>
				) : !data ? (
					<Frame title="Loading access change" closeRef={closeRef} busy>
						<div className="space-y-4" data-state="loading">
							<Skeleton className="h-6 w-3/4" />
							{Array.from({ length: 5 }, (_, i) => (
								<div key={i} className="flex gap-4">
									<Skeleton className="h-4 w-28" />
									<Skeleton className="h-4 w-1/2" />
								</div>
							))}
						</div>
					</Frame>
				) : (
					<Body data={data} closeRef={closeRef} />
				)}
			</SheetContent>
		</Sheet>
	);
}

/** The close button every state carries. */
function CloseButton({ closeRef }: { closeRef: RefObject<HTMLButtonElement | null> }) {
	return (
		<SheetClose ref={closeRef} render={<Button variant="ghost" size="icon" aria-label="Close" />}>
			<X aria-hidden />
		</SheetClose>
	);
}

/** A sheet state with no request to show (loading, error, not available). */
function Frame({
	title,
	closeRef,
	busy = false,
	children,
}: {
	title: string;
	closeRef: RefObject<HTMLButtonElement | null>;
	busy?: boolean;
	children: React.ReactNode;
}) {
	return (
		<>
			<header className="flex items-start gap-3 border-b p-5">
				<SheetTitle className="min-w-0 flex-1 text-ui-xl">{title}</SheetTitle>
				<SheetDescription className="sr-only">An access change an agent asked a person to approve.</SheetDescription>
				<CloseButton closeRef={closeRef} />
			</header>
			<div className="min-h-0 flex-1 overflow-y-auto p-5" aria-busy={busy || undefined}>
				{children}
			</div>
		</>
	);
}

/** The loaded sheet: header, the change, the request, the note, and the decision footer. */
function Body({ data, closeRef }: { data: AccessChangeSheetData; closeRef: RefObject<HTMLButtonElement | null> }) {
	const { request } = data;
	const through = requestedThrough(request);
	const groupMappingChange = previewedGroupMappingChange(request.feature, request.change);
	return (
		<>
			<header className="flex items-start gap-3 border-b p-5">
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<AccessChangeStatusBadge status={request.status} />
						{request.status === "pending" ? <ApprovalCountdown expiresAt={request.expires_at} announce /> : null}
					</div>
					<SheetTitle className="mt-1.5 text-ui-xl text-text-primary">{request.feature_label}</SheetTitle>
					<SheetDescription className="mt-0.5 text-ui-sm text-text-secondary">
						Requested {formatRelative(request.created_at)} through {through.name}.
					</SheetDescription>
				</div>
				<CloseButton closeRef={closeRef} />
			</header>
			<div data-slot="access-change-sheet-body" className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5">
				<section aria-label="Change">
					<SectionHeading level={3} title="Change" description={request.summary} />
					<dl className="mt-2 divide-y divide-border" data-slot="access-change-diff">
						{changeLines(request.change).map((line) => (
							<Fact key={line.path} term={line.path}>
								<span className="break-words font-mono">{line.value}</span>
							</Fact>
						))}
						<Fact term="Digest">
							<span className="font-mono">{request.digest_prefix}</span>
						</Fact>
					</dl>
				</section>
				{/* Turning enforced SSO on: the same lock-out list the console's own confirmation shows
				    (#8650 Q7), because approving runs that same switch as you. */}
				{request.status === "pending" && asksToEnforceSso(request.feature, request.change) ? <ApprovalLockout /> : null}
				{/* Setting the group source or linking a team: the same preview the console's own Save or
				    Link shows (#8651 Q12), because approving runs that same write as you. */}
				{request.status === "pending" && groupMappingChange ? <GroupMappingApprovalPreview change={groupMappingChange} /> : null}
				<section aria-label="Request">
					<SectionHeading level={3} title="Request" />
					<dl className="mt-2 divide-y divide-border">
						<Fact term="For">{request.requester_name ?? "A member of this organization"}</Fact>
						<Fact term="Through">
							<span className="flex items-center gap-2">
								<RequesterMark approval={request} />
								<span>{through.name}</span>
								{through.kind ? <span className="text-text-tertiary">{through.kind}</span> : null}
							</span>
						</Fact>
						{request.approver_name ? <Fact term="Decided by">{request.approver_name}</Fact> : null}
						{request.outcome ? <Fact term="Why it was not applied">{request.outcome}</Fact> : null}
						{request.decision_reason ? <Fact term="Reason for denying">{request.decision_reason}</Fact> : null}
					</dl>
				</section>
				{request.note ? (
					<section aria-labelledby="access-change-note" className="space-y-2">
						<figure className="rounded-md border border-dashed p-3">
							<figcaption className="flex items-center justify-between gap-2">
								<span id="access-change-note" className="font-mono text-ui-2xs uppercase tracking-wide text-text-secondary">
									Note from the requester
								</span>
								<span className="text-ui-sm text-text-tertiary">Not checked by Alethia</span>
							</figcaption>
							<blockquote className="mt-1 whitespace-pre-wrap break-words text-ui-md text-text-primary">{request.note}</blockquote>
						</figure>
						<p className="text-ui-sm text-text-secondary">
							Decide on the change above. The note is written by {through.name} and can say anything.
						</p>
					</section>
				) : null}
			</div>
			{request.status === "pending" ? (
				<footer className="border-t p-5" data-slot="access-change-decision">
					<Decision request={request} canDecide={data.canDecide} />
				</footer>
			) : null}
		</>
	);
}

/** The footer of a waiting request: Approve and Deny, or why this person cannot decide. */
function Decision({ request, canDecide }: { request: AccessChangeItem; canDecide: boolean }) {
	const [refusal, setRefusal] = useState<string | null>(null);
	const decide = useActionMutation(decideAccessChangeRequest, {
		invalidates: [orpc.approvals.key()],
		onRefusal: (error) => setRefusal(error.message),
	});
	if (!canDecide) {
		return (
			<p className="text-ui-md text-text-primary">
				Deciding needs a recent console sign-in and permission to manage members. Ask an owner of this organization.
			</p>
		);
	}
	const pendingDecision = decide.isPending ? decide.variables?.decision : undefined;
	return (
		<div className="space-y-3">
			{refusal ? (
				<p role="alert" className="text-ui-sm text-text-primary">
					{refusal}
				</p>
			) : null}
			<p className="text-ui-sm text-text-secondary">
				Approving makes this change as you, with your own permissions. If you could not make it yourself, it is not made.
			</p>
			<div className="flex justify-end gap-2">
				<Button
					variant="outline"
					disabled={decide.isPending}
					pending={pendingDecision === "reject"}
					onClick={() => decide.submit({ id: request.id, decision: "reject" })}
				>
					Deny
				</Button>
				<Button
					disabled={decide.isPending}
					pending={pendingDecision === "approve"}
					onClick={() => decide.submit({ id: request.id, decision: "approve" })}
				>
					Approve and apply
				</Button>
			</div>
		</div>
	);
}
