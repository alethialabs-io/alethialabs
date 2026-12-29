"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// AN ACCESS CHANGE IN THE INBOX PANE (EDN-P1 #8737; approvals final design 2026-12-26 §5): an agent asked
// to change an identity setting, and a person decides it here as they decide a plan. It is a row of the
// same rail, and the pane names it in the URL (`?change=<id>`), the link the agent and the owners'
// notice carry.
//
// WHAT THE APPROVER SEES: the setting, the change as the setting's write will receive it (every field,
// flattened), the digest the agent was given, who asked and through what, and the note as untrusted
// text. Never a secret: the request path refuses a change that names one. A request to turn enforced
// SSO on also shows who it would lock out, as the console's own confirmation does (#8650).
//
// THE SERVER DECIDES. Approve runs the setting's own console write as the person who clicked, with
// their permissions and entitlement; the answer is the request as it then stands — Applied, or Not
// applied with the write's own reason.

import { formatDate, formatMinutes } from "@repo/format";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { Clock, Lock } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { type Ref, type RefObject, useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useSecondsClock } from "@/components/jobs/columns";
import {
	GroupMappingApprovalPreview,
	previewedGroupMappingChange,
} from "@/components/settings/sso-group-mapping/approval-preview";
import { ApprovalLockout, asksToEnforceSso } from "@/components/settings/sso-policy/approval-lockout";
import { dateLocaleFor } from "@/i18n/locales";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { decideAccessChangeRequest } from "@/lib/approvals/access-change/actions";
import type { AccessChangeItem } from "@/lib/approvals/access-change/read";
import type { AccessChangeSheet } from "@/lib/approvals/access-change/rpc";
import { orpc } from "@/lib/rpc/client";
import { ACCESS_CHANGE_STATUS, changeLines } from "./access-change-vocabulary";
import { ReauthCallout, ReauthRefusedDialog, signInAgain, useDenyDraft, useReauthReturn, useSignInAge } from "./approval-reauth";
import { remainingAt } from "./approval-remaining";
import { APPROVE_GUARD_MS, type DecisionHandle, DenyForm } from "./approval-decision";
import { ApprovalDigest } from "./approval-digest";
import { RequesterMark } from "./approval-marks";
import { ApprovalNote } from "./approval-note";
import { Fact } from "./approval-sections";
import { requestedThrough } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import { KeyCap } from "./approvals-keys";
import { FullReviewLink, LinkCopy, type LinkCopyHandle } from "./link-copy";
import { DECISION_GRID, PANE_BODY, PANE_FOOT, PANE_HEAD, PANE_TITLE, SUB_LABEL } from "./layout";
import { useDisplayZone, useRelativeTime } from "@/components/time/relative-time";

/** An access change request's status as a badge. */
function AccessChangeStatusBadge({ status }: { status: AccessChangeItem["status"] }) {
	const t = useTranslations("approvals.words.access");
	const { tier } = ACCESS_CHANGE_STATUS[status];
	return <StatusBadge status={status} tier={tier} label={t(status)} />;
}

/** The props of {@link AccessChangePane}. */
export interface AccessChangePaneProps {
	data: AccessChangeSheet;
	/** The link Copy link copies: this request in the inbox. */
	href: string;
	copyRef?: Ref<LinkCopyHandle>;
	decisionRef?: Ref<DecisionHandle>;
	openedAt: RefObject<number>;
	onDecided: (decision: "approve" | "reject") => void;
	onNext?: () => void;
	/** A decision made elsewhere while this was open (live). */
	raced: boolean;
	/** Its full review, linked from the header; unset on the review page itself. */
	reviewHref?: string;
}

/** The loaded access change in the pane: header, the change, who asked, the note, the decision. */
export function AccessChangePane({ data, href, copyRef, decisionRef, openedAt, onDecided, onNext, raced, reviewHref }: AccessChangePaneProps) {
	const rel = useRelativeTime();
	const { request } = data;
	const t = useTranslations("approvals.access");
	const ts = useTranslations("approvals.pane");
	const words = useApprovalWords();
	const through = requestedThrough(request, words);
	const groupMappingChange = previewedGroupMappingChange(request.feature, request.change);
	const [flash, setFlash] = useState(false);
	const pending = request.status === "pending";
	/** Highlights the digest briefly; the effect below ends the highlight. */
	const flashDigest = () => setFlash(true);
	// Cleared on unmount, so the timer never sets state on a torn-down tree (approval-pane.tsx says why).
	useEffect(() => {
		if (!flash) return;
		const timer = setTimeout(() => setFlash(false), 600);
		return () => clearTimeout(timer);
	}, [flash]);
	return (
		<section aria-label={request.feature_label} data-testid="access-change-pane" className="overflow-hidden rounded-md border bg-background">
			<header className={PANE_HEAD}>
				<div className="min-w-0 flex-1">
					<SectionHeading className={PANE_TITLE} title={request.feature_label} />
					<p className="mt-1.5 flex items-start gap-1.5 text-ui-md text-text-secondary">
						<span className="mt-0.5 shrink-0">
							<RequesterMark approval={request} />
						</span>
						<span className="min-w-0">
							{ts("requestedBy", {
								when: rel(request.created_at),
								who: request.requester_name ?? t("aMember"),
								through: through.name,
							})}
						</span>
						{!pending ? <AccessChangeStatusBadge status={request.status} /> : null}
					</p>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{reviewHref ? <FullReviewLink href={reviewHref} /> : null}
					<LinkCopy href={href} handleRef={copyRef} />
				</div>
			</header>
			{raced ? <RacedNotice approver={request.approver_name} at={request.decided_at} status={request.status} onNext={onNext} /> : null}
			<div className={cn("grid gap-6", PANE_BODY, DECISION_GRID)}>
				<div className="min-w-0 space-y-6">
					<section aria-label={t("change")}>
						<p className={SUB_LABEL}>{t("change")}</p>
						<p className="mt-1 text-ui-md text-text-tertiary">{request.summary}</p>
						<dl className="mt-2 divide-y divide-border" data-slot="access-change-diff">
							{changeLines(request.change).map((line) => (
								<Fact key={line.path} term={line.path}>
									<span className="break-words font-mono">{line.value}</span>
								</Fact>
							))}
						</dl>
					</section>
					{/* Turning enforced SSO on: the same lock-out list the console's own confirmation shows
					    (#8650 Q7), because approving runs that same switch as you. */}
					{pending && asksToEnforceSso(request.feature, request.change) ? <ApprovalLockout /> : null}
					{/* Setting the group source or linking a team: the same preview the console's own Save or
					    Link shows (#8651 Q12), because approving runs that same write as you. */}
					{pending && groupMappingChange ? <GroupMappingApprovalPreview change={groupMappingChange} /> : null}
					{!pending ? (
						<dl className="divide-y divide-border">
							{request.approver_name ? <Fact term={t("decidedBy")}>{request.approver_name}</Fact> : null}
							{request.outcome ? <Fact term={t("whyNotApplied")}>{request.outcome}</Fact> : null}
							{request.decision_reason ? (
								<Fact term={t("denyReason")}>
									<span className="whitespace-pre-wrap break-words">{request.decision_reason}</span>
								</Fact>
							) : null}
						</dl>
					) : null}
				</div>
				<div className="space-y-4">
					<ApprovalDigest
						prefix={request.digest_prefix}
						via={through.name}
						pending={pending}
						canDecide={data.canDecide}
						requesterName={request.requester_name}
						secondPerson={false}
						flash={flash}
					/>
					<ApprovalNote note={request.note} via={through.name} />
				</div>
			</div>
			{pending ? (
				<footer className={PANE_FOOT} role="group" aria-label={ts("decision")} data-slot="access-change-decision">
					<AccessDecision
						data={data}
						href={href}
						via={through.name}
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

/** "Dana Petrova approved this at 14:06, while you had it open." plus Next request (§5). */
export function RacedNotice({
	approver,
	at,
	status,
	onNext,
}: {
	approver: string | null;
	at: string | null;
	status: string;
	onNext?: () => void;
}) {
	const t = useTranslations("approvals.pane");
	const dateLocale = dateLocaleFor(useLocale());
	const zone = useDisplayZone();
	const decision = status === "rejected" ? "denied" : status === "expired" || status === "superseded" ? "ended" : "approved";
	const when = at ? formatDate(at, "datetime", zone, dateLocale) : "";
	return (
		<div className="border-b p-5">
			<Alert>
				<AlertTitle>
					{decision === "approved"
						? t("racedApproved", { name: approver ?? t("aTeammate"), at: when })
						: decision === "denied"
							? t("racedDenied", { name: approver ?? t("aTeammate"), at: when })
							: t("racedEnded", { at: when })}
				</AlertTitle>
				<AlertDescription className="flex flex-wrap items-center justify-between gap-2">
					<span>{t("racedBody")}</span>
					{onNext ? (
						<Button variant="outline" size="sm" onClick={onNext}>
							{t("nextRequest")} <KeyCap inButton>J</KeyCap>
						</Button>
					) : null}
				</AlertDescription>
			</Alert>
		</div>
	);
}

/** The decision of a waiting access change: Deny and Approve, the deny reason, or who can decide. */
function AccessDecision({
	data,
	href,
	via,
	handleRef,
	openedAt,
	onFlashDigest,
	onDecided,
	onNext,
}: {
	data: AccessChangeSheet;
	href: string;
	via: string;
	handleRef?: Ref<DecisionHandle>;
	openedAt: RefObject<number>;
	onFlashDigest: () => void;
	onDecided: (decision: "approve" | "reject") => void;
	onNext?: () => void;
}) {
	const { request, canDecide, approveBlock } = data;
	const t = useTranslations("approvals.access");
	const td = useTranslations("approvals.decision");
	const dateLocale = dateLocaleFor(useLocale());
	const zone = useDisplayZone();
	const formatLocale = useFormatLocale();
	const now = useSecondsClock();
	const left = now === null ? null : remainingAt(request.expires_at, now);
	// What is left of the window: the footer row's first item, in the decision bar and in the sign-in step.
	const timeLeft = left ? (
		<span className={cn("mr-auto inline-flex items-center gap-1.5 font-mono text-ui-sm", left.soon ? "text-text-primary" : "text-text-secondary")}>
			{left.soon ? <Clock aria-hidden className="size-3.5" /> : null}
			{td("timeLeft", { time: formatMinutes(Math.max(1, Math.ceil(left.ms / 60_000)), formatLocale) })}
		</span>
	) : null;
	const blockId = useId();
	// Sign in again (§4–§5), as on a plan approval: known before the click, or refused at it.
	const signIn = useSignInAge(data.sessionFreshUntil);
	useReauthReturn(request.id, data.sessionFreshUntil);
	const kept = useDenyDraft(request.id);
	const reasonRef = useRef("");
	const [refusedAtClick, setRefusedAtClick] = useState(false);
	const [reauthRefused, setReauthRefused] = useState(false);
	const [denyingNow, setDenying] = useState(false);
	const denying = denyingNow || kept.draft !== null;
	const [refusal, setRefusal] = useState<string | null>(null);
	const decide = useActionMutation(decideAccessChangeRequest, {
		invalidates: [orpc.approvals.key()],
		// The pane turns into the decided outcome, so the screen is the confirmation: no toast.
		outcome: { on: "screen" },
		onRefusal: (error) => {
			if ("code" in error && error.code === "reauthentication_required") {
				setReauthRefused(true);
				setRefusedAtClick(true);
				return;
			}
			setRefusal(error.message);
			setDenying(false);
			kept.clear();
		},
		onSuccess: (_data, variables) => {
			setDenying(false);
			kept.clear();
			onDecided(variables.decision);
		},
	});
	const expired = left?.expired === true;
	const needsReauth = signIn.stale || reauthRefused;
	const mayApprove = canDecide && approveBlock === null && !expired && !needsReauth;
	const mayDeny = canDecide && !expired && !needsReauth;
	/** Leaves to sign in, keeping a typed denial reason for when the person is back. */
	const goSignIn = () => void signInAgain(request.id, denying ? reasonRef.current : null);
	useImperativeHandle(handleRef, () => ({
		approve: () => {
			if (!mayApprove || decide.isPending) return;
			if (Date.now() - openedAt.current < APPROVE_GUARD_MS) {
				onFlashDigest();
				return;
			}
			decide.submit({ id: request.id, decision: "approve" });
		},
		deny: () => {
			if (mayDeny && !decide.isPending) setDenying(true);
		},
	}));

	if (!canDecide) {
		const names = data.deciders?.names ?? [];
		return (
			<div className="space-y-3" data-decision="cannot-decide">
				<p className="text-ui-md text-text-primary">
					{names.length ? t("whoCanDecideNames", { names: names.join(", "), more: data.deciders?.more ?? 0 }) : t("cannotDecide")}
				</p>
				<LinkCopy href={href} variant="label" />
			</div>
		);
	}
	if (expired) {
		return (
			<div role="status" className="space-y-3" data-decision="expired-while-open">
				<p className="text-ui-md text-text-primary">
					{t("expiredWhileOpen", { at: formatDate(request.expires_at, "datetime", zone, dateLocale) })}
				</p>
				{onNext ? (
					<Button variant="outline" onClick={onNext}>
						{td("nextRequest")} <KeyCap inButton>J</KeyCap>
					</Button>
				) : null}
			</div>
		);
	}
	if (needsReauth) {
		return (
			<>
				<ReauthCallout signedInAt={signIn.signedInAt} onSignIn={goSignIn} timeLeft={timeLeft} />
				<ReauthRefusedDialog open={refusedAtClick} onOpenChange={setRefusedAtClick} onSignIn={goSignIn} />
			</>
		);
	}
	if (denying) {
		return (
			<DenyForm
				requester={request.requester_name}
				via={via}
				pending={decide.isPending}
				defaultReason={kept.draft ?? ""}
				onReasonChange={(reason) => {
					reasonRef.current = reason;
				}}
				onBack={() => {
					setDenying(false);
					kept.clear();
				}}
				onSubmit={(reason) => decide.submit({ id: request.id, decision: "reject", reason })}
			/>
		);
	}
	const pendingDecision = decide.isPending ? decide.variables?.decision : undefined;
	return (
		<div className="space-y-3" data-decision="pending">
			{refusal ? (
				<p role="alert" className="text-ui-sm text-text-primary">
					{refusal}
				</p>
			) : null}
			{approveBlock ? (
				<Alert id={blockId}>
					<Lock aria-hidden />
					<AlertTitle>{td(`block.${approveBlock.reason}.title`, { via, verb: "change" })}</AlertTitle>
					<AlertDescription>{approveBlock.message}</AlertDescription>
				</Alert>
			) : (
				<p className="text-ui-md text-text-secondary">{t("approveNote")}</p>
			)}
			<div className="flex flex-wrap items-center gap-2">
				{timeLeft ?? <span className="mr-auto" />}
				<Button variant="ghost" size="lg" aria-keyshortcuts="d" disabled={decide.isPending} pending={pendingDecision === "reject"} onClick={() => setDenying(true)}>
					{t("deny")} <KeyCap inButton>D</KeyCap>
				</Button>
				<Button
					size="lg"
					disabled={decide.isPending || approveBlock !== null}
					aria-describedby={approveBlock ? blockId : undefined}
					pending={pendingDecision === "approve"}
					aria-keyshortcuts="a"
					onClick={() => decide.submit({ id: request.id, decision: "approve" })}
				>
					{t("approve")} <KeyCap inButton>A</KeyCap>
				</Button>
			</div>
		</div>
	);
}
