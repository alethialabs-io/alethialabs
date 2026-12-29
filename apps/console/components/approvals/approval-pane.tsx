"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE OPEN REQUEST (approvals final design 2026-12-26 §3): the inbox's right-hand pane — or, on a phone,
// the page. It reads the request by id (`approvals.get`, or `approvals.accessChanges.get` for an access
// change), never by finding its row in the rail, so an agent's link to a request the rail has not paged
// to opens all the same. It hugs its content: band, title and byline, what will change, the digest and
// the note, and the decision as its footer. A decided request shows the four-step outcome instead.
//
// LIVE WITHOUT POLLING. A decision, a use and a supersede fire the `environments` topic, which
// invalidates `orpc.approvals.key()` (lib/query/topics.ts). A request someone else decides while it is
// open flips here with no reload and says so (§5, "Decided by someone else while open"); one whose
// window closes flips on the client's clock and re-reads once, a timer, not a poll.

import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Lock } from "lucide-react";
import { useTranslations } from "next-intl";
import { SectionHeading } from "@repo/ui/section-heading";
import { type Ref, type RefObject, useEffect, useState } from "react";
import { useViewer } from "@/components/providers/viewer-provider";
import { orpc } from "@/lib/rpc/client";
import { accessChangeReviewPath, approvalReviewPath } from "@/lib/approvals/paths";
import type { ApprovalSheet } from "@/lib/rpc/procedures/approvals";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { AccessChangePane, RacedNotice } from "./access-change-pane";
import { ApprovalDecision, type DecisionHandle } from "./approval-decision";
import { ApprovalDigest } from "./approval-digest";
import { RequesterMark } from "./approval-marks";
import { ApprovalNote } from "./approval-note";
import { ApprovalOutcome } from "./approval-outcome";
import { ApprovalChanges } from "./approval-sections";
import { approvalTitle, requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import { FullReviewLink, LinkCopy, type LinkCopyHandle } from "./link-copy";
import { personInSentence } from "./approval-person";
import { useRelativeTime } from "@/components/time/relative-time";
import { bandOf } from "./review-opening-model";
import { DECISION_GRID, PANE_BODY, PANE_FOOT, PANE_HEAD, PANE_TITLE } from "./layout";


/**
 * A request's title as the mockup sets it: "Deploy · data-platform / prod-eu", the separators quiet
 * and the environment in mono. The same words as `approvalTitle`, which names the pane for a reader.
 */
export function ApprovalTitleText({ approval }: { approval: { operation: ApprovalSheet["approval"]["operation"]; project_name: string; environment_name: string | null } }) {
	const words = useApprovalWords();
	return (
		<span title={approvalTitle(approval, words)}>
			{words.operation[approval.operation]} <span className="text-text-tertiary">·</span> {approval.project_name}
			{approval.environment_name !== null ? (
				<>
					{" "}
					<span className="text-text-tertiary">/</span> <span className="font-mono">{approval.environment_name}</span>
				</>
			) : null}
		</span>
	);
}

/** The only id shape the reads accept; anything else is "not available" without a request. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Which request the URL names. */
export type PaneSelection = { kind: "approval" | "access"; id: string };

/** The props of {@link ApprovalPane}. */
export interface ApprovalPaneProps {
	selection: PaneSelection;
	orgSlug: string;
	/** The link this request is copied as. */
	href: string;
	decisionRef?: Ref<DecisionHandle>;
	copyRef?: Ref<LinkCopyHandle>;
	/** When the request opened, written by the inbox (the `A` guard). */
	openedAt: RefObject<number>;
	/** The decision went through here. */
	onDecided: (decision: "approve" | "reject") => void;
	/** The next request in the tab, when there is one. */
	onNext?: () => void;
	/** On a phone: back to the list. */
	onBack?: () => void;
}

/**
 * Tracks, per request, whether it was seen waiting since it opened and whether this person decided it,
 * so a request that stops waiting for any other reason reads as decided elsewhere. Derived in render
 * (the stored-previous-value pattern), not in an effect.
 */
export function useRaced(id: string, status: string | undefined) {
	const [seen, setSeen] = useState<{ id: string; sawPending: boolean; decidedHere: boolean }>({ id, sawPending: false, decidedHere: false });
	if (seen.id !== id) setSeen({ id, sawPending: status === "pending", decidedHere: false });
	else if (status === "pending" && !seen.sawPending) setSeen({ ...seen, sawPending: true });
	const raced = seen.id === id && seen.sawPending && !seen.decidedHere && status !== undefined && status !== "pending";
	return { raced, markDecided: () => setSeen((s) => ({ ...s, decidedHere: true })) };
}

/** The open request: its read's states, then the plan approval's or the access change's pane. */
export function ApprovalPane(props: ApprovalPaneProps) {
	return props.selection.kind === "access" ? <AccessPaneHost {...props} /> : <PlanPaneHost {...props} />;
}

/** A pane state with no request to show: not available, failed, or loading. */
function PaneFrame({ children, onBack, busy = false }: { children: React.ReactNode; onBack?: () => void; busy?: boolean }) {
	const t = useTranslations("approvals.pane");
	return (
		<section aria-label={t("label")} aria-busy={busy || undefined} className="rounded-md border bg-surface p-5">
			{onBack ? <BackButton onBack={onBack} /> : null}
			{children}
		</section>
	);
}

/** The phone's way back to the list. */
function BackButton({ onBack }: { onBack: () => void }) {
	const t = useTranslations("approvals.pane");
	return (
		<Button variant="ghost" size="sm" className="mb-3 -ml-2 md:hidden" onClick={onBack}>
			<ArrowLeft aria-hidden />
			{t("back")}
		</Button>
	);
}

/** The shared not-available, failed and loading states. */
export function ReadStates({ valid, error, refetch, onBack }: { valid: boolean; error: unknown; refetch: () => void; onBack?: () => void }) {
	const t = useTranslations("approvals.pane");
	const refusal = readRefusalOf(error);
	if (!valid || refusal === "not-found" || refusal === "forbidden") {
		// Missing and invisible read the same, by design (§10): the words never say which.
		return (
			<PaneFrame onBack={onBack}>
				<EmptyState data-state="not-available" icon={<Lock />} level={2} title={t("unavailableTitle")} description={t("unavailableDescription")} />
			</PaneFrame>
		);
	}
	if (error) {
		return (
			<PaneFrame onBack={onBack}>
				<RegionError title={t("loadFailedTitle")} description={t("loadFailedDescription")} onRetry={refetch} />
			</PaneFrame>
		);
	}
	return (
		<PaneFrame onBack={onBack} busy>
			<div className="space-y-4" data-state="loading">
				<Skeleton className="h-6 w-2/3" />
				<Skeleton className="h-4 w-1/2" />
				<Skeleton className="h-24 w-full" />
				<Skeleton className="h-10 w-full" />
			</div>
		</PaneFrame>
	);
}

/** Re-reads the inbox once when a waiting request's window closes (expiry fires no change hint). */
export function useExpiryReread(expiresAt: string | null) {
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!expiresAt) return;
		const wait = Date.parse(expiresAt) - Date.now();
		if (!(wait > 0)) return;
		const timer = setTimeout(() => void queryClient.invalidateQueries({ queryKey: orpc.approvals.key() }), wait + 1000);
		return () => clearTimeout(timer);
	}, [expiresAt, queryClient]);
}

/** The access change host. */
function AccessPaneHost({ selection, orgSlug, href, decisionRef, copyRef, openedAt, onDecided, onNext, onBack }: ApprovalPaneProps) {
	const valid = UUID.test(selection.id);
	const read = useQuery({
		...orpc.approvals.accessChanges.get.queryOptions({ input: { id: selection.id } }),
		enabled: valid,
		retry: retryUnlessRefused,
		refetchOnWindowFocus: true,
	});
	const data = read.data;
	const { raced, markDecided } = useRaced(selection.id, data?.request.status);
	useExpiryReread(data?.request.status === "pending" ? data.request.expires_at : null);
	if (!valid || !data) return <ReadStates valid={valid} error={read.error} refetch={() => void read.refetch()} onBack={onBack} />;
	return (
		<div>
			{onBack ? <BackButton onBack={onBack} /> : null}
			<AccessChangePane
				data={data}
				href={href}
				reviewHref={accessChangeReviewPath(orgSlug, selection.id)}
				copyRef={copyRef}
				decisionRef={decisionRef}
				openedAt={openedAt}
				raced={raced}
				onNext={onNext}
				onDecided={(decision) => {
					markDecided();
					onDecided(decision);
				}}
			/>
		</div>
	);
}

/** The plan approval host. */
function PlanPaneHost({ selection, orgSlug, href, decisionRef, copyRef, openedAt, onDecided, onNext, onBack }: ApprovalPaneProps) {
	const valid = UUID.test(selection.id);
	const read = useQuery({
		...orpc.approvals.get.queryOptions({ input: { id: selection.id } }),
		enabled: valid,
		retry: retryUnlessRefused,
		refetchOnWindowFocus: true,
	});
	const data = read.data;
	const { raced, markDecided } = useRaced(selection.id, data?.approval.status);
	useExpiryReread(data?.approval.status === "pending" ? data.approval.expires_at : null);
	if (!valid || !data) return <ReadStates valid={valid} error={read.error} refetch={() => void read.refetch()} onBack={onBack} />;
	return (
		<div>
			{onBack ? <BackButton onBack={onBack} /> : null}
			<PlanPane
				data={data}
				orgSlug={orgSlug}
				href={href}
				decisionRef={decisionRef}
				copyRef={copyRef}
				openedAt={openedAt}
				raced={raced}
				onNext={onNext}
				onDecided={(decision) => {
					markDecided();
					onDecided(decision);
				}}
			/>
		</div>
	);
}

/** The loaded plan approval. */
function PlanPane({
	data,
	orgSlug,
	href,
	decisionRef,
	copyRef,
	openedAt,
	raced,
	onDecided,
	onNext,
}: {
	data: ApprovalSheet;
	orgSlug: string;
	href: string;
	decisionRef?: Ref<DecisionHandle>;
	copyRef?: Ref<LinkCopyHandle>;
	openedAt: RefObject<number>;
	raced: boolean;
	onDecided: (decision: "approve" | "reject") => void;
	onNext?: () => void;
}) {
	const rel = useRelativeTime();
	const { approval } = data;
	const t = useTranslations("approvals.pane");
	const words = useApprovalWords();
	const { viewer } = useViewer();
	const viewerId = viewer?.id ?? null;
	const via = requesterName(approval, words);
	const band = bandOf(data);
	const pending = approval.status === "pending";
	const [flash, setFlash] = useState(false);
	/** Highlights the digest briefly; the effect below ends the highlight. */
	const flashDigest = () => setFlash(true);
	// The timer that ends the highlight is cleared when the pane unmounts. A bare setTimeout kept
	// running after an unmount and set state on a torn-down tree: in the unit suite it fired after the
	// test environment was gone ("window is not defined") and failed a whole shard.
	useEffect(() => {
		if (!flash) return;
		const timer = setTimeout(() => setFlash(false), 600);
		return () => clearTimeout(timer);
	}, [flash]);
	const who = personInSentence({ userId: approval.requester_user_id, name: approval.requester_name }, viewerId, { you: t("you"), fallback: t("unknownPerson") });
	// The viewer did not ask and the org's second-person rule covers it: compare with the requester.
	const secondPerson = data.reviewKind === "second_person";

	return (
		<section
			aria-label={approvalTitle(approval, words)}
			data-testid="approval-pane"
			data-status={approval.status}
			className={cn("overflow-hidden rounded-md border bg-background", band && "border-foreground")}
		>
			{band ? (
				<div data-band={band} className="flex items-center gap-2 bg-foreground px-6 py-[7px] font-mono text-ui-xs uppercase tracking-wide text-background">
					<AlertTriangle aria-hidden className="size-3.5" />
					{band === "destroy" ? t("bandDestroy") : t("bandProduction")}
				</div>
			) : null}
			<header className={PANE_HEAD}>
				<div className="min-w-0 flex-1">
					<SectionHeading className={PANE_TITLE} title={<ApprovalTitleText approval={approval} />} />
					{/* The mark keeps to the first line of the byline: wrapped, it was left alone on a line
					    above the sentence at 1280 (fidelity audit APR-2). */}
					<p className="mt-1.5 flex items-start gap-1.5 text-ui-md text-text-secondary">
						<span className="mt-0.5 shrink-0">
							<RequesterMark approval={approval} />
						</span>
						<span className="min-w-0">{t("requestedBy", { when: rel(approval.created_at), who, through: via })}</span>
					</p>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<FullReviewLink href={approvalReviewPath(orgSlug, approval.id)} />
					<LinkCopy href={href} handleRef={copyRef} />
				</div>
			</header>
			{raced ? <RacedNotice approver={approval.approver_name} at={approval.decided_at} status={approval.status} onNext={onNext} /> : null}
			{pending ? (
				<div className={cn("grid gap-6", PANE_BODY, DECISION_GRID)}>
					<div className="min-w-0">
						<ApprovalChanges approval={approval} orgSlug={orgSlug} />
					</div>
					<div className="space-y-4">
						<ApprovalDigest
							prefix={approval.digest_prefix}
							via={via}
							pending
							canDecide={data.canDecide}
							requesterName={approval.requester_name}
							secondPerson={secondPerson}
							flash={flash}
						/>
						<ApprovalNote note={approval.note} via={via} />
					</div>
				</div>
			) : (
				<div className={cn("space-y-5", PANE_BODY)}>
					<ApprovalOutcome approval={approval} orgSlug={orgSlug} viewerId={viewerId} />
					<div className={cn("grid gap-6", DECISION_GRID)}>
						<div className="min-w-0 space-y-4">
							<ApprovalChanges approval={approval} orgSlug={orgSlug} decided />
							{approval.decision_reason ? (
								<figure className="rounded-md border border-dashed p-3">
									<figcaption className="font-mono text-ui-2xs uppercase tracking-wide text-text-secondary">
										{t("reasonFrom", { name: personInSentence({ userId: approval.approver_user_id, name: approval.approver_name }, viewerId, { you: t("you"), fallback: t("aTeammate") }) })}
									</figcaption>
									<blockquote className="mt-1 whitespace-pre-wrap break-words text-ui-md text-text-primary">{approval.decision_reason}</blockquote>
								</figure>
							) : null}
						</div>
						<ApprovalDigest
							prefix={approval.digest_prefix}
							via={via}
							pending={false}
							canDecide={data.canDecide}
							requesterName={approval.requester_name}
							secondPerson={false}
						/>
					</div>
				</div>
			)}
			{pending ? (
				<footer className={PANE_FOOT} role="group" aria-label={t("decision")} data-slot="approval-decision">
					<ApprovalDecision
						sheet={data}
						orgSlug={orgSlug}
						copyHref={href}
						reviewHref={approvalReviewPath(orgSlug, approval.id)}
						handleRef={decisionRef}
						openedAt={openedAt}
						onFlashDigest={flashDigest}
						onDecided={onDecided}
						onNext={onNext}
					/>
				</footer>
			) : null}
		</section>
	);
}
