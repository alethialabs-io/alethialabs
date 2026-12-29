"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE DECISION (approvals final design 2026-12-26 §3–§5): one component for every host — the inbox
// pane's footer and the full review's readiness box (`host`). The difference between hosts is layout
// (the buttons in a row, or stacked) and one rule: a request `reviewKind` names (a destroy or project
// delete, a plan over 25 resources, a production second-person review) is approved only in the full
// review. In the pane its footer says why and offers Deny and "Open full review"; `A` flashes the
// digest. The review route sends `fullReview` with its approve, and the server refuses an approve of
// such a request without it (lib/approvals/decide.ts), so the missing button is not the control.
//
// THE SERVER DECIDES, THIS ONLY ASKS. `decideApplyApproval` re-checks everything at decision time —
// the session's age (for Deny too), the verb, the status, the expiry, the plan binding and the org's
// policy — and refuses with a sentence for a person. The read (`approvals.get`) answers the same policy
// question in advance (`approveBlock`), so Approve is disabled with its reason before anyone presses
// it; a stale pane that is approved anyway is refused by the server and re-read.
//
// HOW A REFUSAL IS SHOWN. The action answers with the server's sentence AND its `ApprovalErrorCode`
// (lib/approvals/refusal.ts), so the footer names the refusal from the code ({@link REFUSAL_COPY}) and
// shows the sentence under it verbatim. An old sign-in is known before the click (`sessionFreshUntil`)
// and the footer becomes one "Sign in again" button; refused at the click instead
// (`reauthentication_required`), a dialog says nothing was decided. Either way a typed denial reason is
// kept and back in the field after signing in (approval-reauth.tsx).
//
// THE KEYS. `A` and `D` reach this through {@link DecisionHandle}. `A` never completes a destroy, a
// project delete or a release: each opens its dialog. `A` within 700 ms of a request opening is ignored
// and the digest flashes instead (§5, "Approve too soon"). In the deny field `⌘↵` sends and `Esc` backs
// out; no other key acts while it has focus.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate, formatMinutes } from "@repo/format";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@repo/ui/alert-dialog";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { Clock, Info, Lock, LogIn, Power } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { type Ref, type RefObject, useId, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { decideApplyApproval } from "@/app/server/actions/approvals";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useSecondsClock } from "@/components/jobs/columns";
import { dateLocaleFor } from "@/i18n/locales";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ApproveBlock } from "@/lib/approvals/decidable";
import { approvalVerb } from "@/lib/approvals/policy";
import { type ApprovalErrorCode, isApprovalErrorCode } from "@/lib/approvals/refusal";
import { changedResources, FULL_REVIEW_RESOURCE_THRESHOLD } from "@/lib/approvals/review-kind";
import { orpc } from "@/lib/rpc/client";
import type { ApprovalSheet } from "@/lib/rpc/procedures/approvals";
import { digestGroups } from "./approval-digest";
import { ReauthCallout, ReauthRefusedDialog, signInAgain, useDenyDraft, useReauthReturn, useSignInAge } from "./approval-reauth";
import { remainingAt } from "./approval-remaining";
import { approvalSubject, OPERATION_VERB, requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import { KeyCap } from "./approvals-keys";
import { LinkCopy } from "./link-copy";
import { useDisplayZone } from "@/components/time/relative-time";

/** The longest deny reason the server stores (`DECISION_REASON_MAX`). */
export const REASON_MAX = 500;

/** `A` within this long of a request opening is ignored (§5, "Approve too soon"). */
export const APPROVE_GUARD_MS = 700;

/** The deny form's schema, with its one message in the reader's language. */
function denySchema(tooLong: string) {
	return z.object({ reason: z.string().max(REASON_MAX, tooLong) });
}

/**
 * The title each refusal the server can raise is shown under, keyed by its code. A `Record` over every
 * code, so a new `ApprovalErrorCode` does not compile until it has its title. The body is always the
 * server's own sentence.
 */
const REFUSAL_COPY: Record<ApprovalErrorCode, { title: ApprovalErrorCode; icon: typeof Lock }> = {
	not_found: { icon: Info, title: "not_found" },
	plan_not_approvable: { icon: Info, title: "plan_not_approvable" },
	not_permitted: { icon: Lock, title: "not_permitted" },
	not_a_person: { icon: Lock, title: "not_a_person" },
	reauthentication_required: { icon: LogIn, title: "reauthentication_required" },
	self_approval: { icon: Info, title: "self_approval" },
	policy_refused: { icon: Lock, title: "policy_refused" },
	not_pending: { icon: Info, title: "not_pending" },
	confirmation_mismatch: { icon: Info, title: "confirmation_mismatch" },
	full_review_required: { icon: Info, title: "full_review_required" },
};

/** The icon of an Approve block. */
function blockIcon(block: ApproveBlock): typeof Lock {
	switch (block.reason) {
		case "agent_access_disabled":
			return Power;
		case "agents_not_on_production":
		case "client_not_allowed":
			return Lock;
		case "self_approval":
			return Info;
	}
}

/** An inline alert: a title, a sentence, and an icon. */
function Notice({ icon: Icon, title, children, id }: { icon: typeof Lock; title: string; children: React.ReactNode; id?: string }) {
	return (
		<Alert id={id}>
			<Icon aria-hidden />
			<AlertTitle>{title}</AlertTitle>
			<AlertDescription>{children}</AlertDescription>
		</Alert>
	);
}

/** What the inbox's `A` and `D` call. */
export interface DecisionHandle {
	approve: () => void;
	deny: () => void;
}

/** The props of {@link ApprovalDecision}. */
export interface ApprovalDecisionProps {
	sheet: ApprovalSheet;
	orgSlug: string;
	/** Where the decision sits: the inbox pane (a row of buttons) or the full review (stacked). */
	host?: "pane" | "review";
	/** The link "Copy link for a teammate" copies. */
	copyHref: string;
	/** `A` and `D` from the inbox. */
	handleRef?: Ref<DecisionHandle>;
	/** When the request opened (epoch ms, written by the host when it opens one), for the `A` guard. */
	openedAt?: RefObject<number>;
	/** Draw the eye to the digest (the `A` guard). */
	onFlashDigest?: () => void;
	/** The decision went through: the inbox moves to the next request. */
	onDecided?: (decision: "approve" | "reject") => void;
	/** Go to the next request (after an expiry while open). */
	onNext?: () => void;
	/** The request's full review, for the pane's "Open full review". */
	reviewHref?: string;
	/**
	 * The review host's typed destroy confirmation, held in the URL (`confirm=destroy`) so a reload
	 * reopens it; it never submits on its own. Unset, the component holds it.
	 */
	confirm?: { open: boolean; onOpenChange: (open: boolean) => void };
}

/**
 * The decision while a request waits: Deny and Approve, the deny reason, the typed destroy or delete
 * confirmation, the release confirmation, a rule block, who can decide, a refusal, or — once the
 * countdown reaches zero with the request open — that it expired and nothing ran. Renders nothing for a
 * request that no longer waits: its host shows the outcome.
 */
export function ApprovalDecision(props: ApprovalDecisionProps) {
	return props.sheet.approval.status === "pending" ? <PendingDecision {...props} /> : null;
}

/** The decision of a request that is still waiting. */
function PendingDecision({
	sheet,
	host = "pane",
	copyHref,
	handleRef,
	openedAt,
	onFlashDigest,
	onDecided,
	onNext,
	reviewHref,
	confirm,
}: ApprovalDecisionProps) {
	const { approval, canDecide, approveBlock } = sheet;
	const t = useTranslations("approvals.decision");
	const words = useApprovalWords();
	const dateLocale = dateLocaleFor(useLocale());
	const zone = useDisplayZone();
	const formatLocale = useFormatLocale();
	const via = requesterName(approval, words);
	const verb = OPERATION_VERB[approval.operation];
	const access = approvalVerb(approval.operation);
	const isDestroy = approval.operation === "destroy";
	const isProjectDelete = approval.operation === "delete_project";
	const isRelease = approval.operation === "release";
	// What the person types to approve: the environment's name for a destroy, the project's for a delete.
	const typedName = isProjectDelete ? approval.project_name : approval.environment_name;
	const confirms = (isDestroy || isProjectDelete) && typedName !== null;
	const now = useSecondsClock();
	const left = now === null ? null : remainingAt(approval.expires_at, now);
	const until = formatDate(approval.expires_at, "datetime", zone, dateLocale);
	const blockId = useId();

	// Sign in again (§4–§5): known before the click from the read, flipping live; or refused at the click.
	const signIn = useSignInAge(sheet.sessionFreshUntil);
	useReauthReturn(approval.id, sheet.sessionFreshUntil);
	const kept = useDenyDraft(approval.id);
	// The denial reason being typed, kept across a sign-in. Written from the field's change handler.
	const reasonRef = useRef("");
	const [refusedAtClick, setRefusedAtClick] = useState(false);
	const [denyingNow, setDenying] = useState(false);
	// A reason kept from before signing in reopens the form with it.
	const denying = denyingNow || kept.draft !== null;
	const [confirmingHere, setConfirmingHere] = useState(false);
	const confirming = confirm ? confirm.open : confirmingHere;
	const setConfirming = (open: boolean) => (confirm ? confirm.onOpenChange(open) : setConfirmingHere(open));
	// Approved only in the full review, and this is not it: the pane offers the review instead.
	const inReview = host === "review";
	const reviewOnly = !inReview && sheet.reviewKind !== null;
	// What the approve sends: the review's acknowledgement, from the review route only.
	const approveInput = { approvalId: approval.id, decision: "approve" as const, ...(inReview ? { fullReview: true as const } : {}) };
	const [releasing, setReleasing] = useState(false);
	// The last refusal: the server's sentence, and its code when it carried an approval code.
	const [refusal, setRefusal] = useState<{ message: string; code: ApprovalErrorCode | null } | null>(null);

	const decide = useActionMutation(decideApplyApproval, {
		invalidates: [orpc.approvals.key()],
		// The pane turns into the decided outcome, so the screen is the confirmation: no toast.
		outcome: { on: "screen" },
		onRefusal: (error) => {
			const code = isApprovalErrorCode(error.code) ? error.code : null;
			setRefusal({ message: error.message, code });
			setConfirming(false);
			setReleasing(false);
			if (code === "reauthentication_required") setRefusedAtClick(true);
			else {
				setDenying(false);
				kept.clear();
			}
		},
		onSuccess: (_data, variables) => {
			setConfirming(false);
			setReleasing(false);
			setDenying(false);
			kept.clear();
			onDecided?.(variables.decision);
		},
	});

	const expired = left?.expired === true;
	const needsReauth = signIn.stale || refusal?.code === "reauthentication_required";
	const mayApprove = canDecide && approveBlock === null && !expired && !needsReauth;
	const mayDeny = canDecide && !expired && !needsReauth;
	/** Leaves to sign in, keeping a typed denial reason for when the person is back. */
	const goSignIn = () => void signInAgain(approval.id, denying ? reasonRef.current : null);

	/** Approve as the button would: a dialog for a destroy, a delete or a release; otherwise at once. */
	const approve = () => {
		if (!mayApprove || decide.isPending) return;
		if (reviewOnly) {
			onFlashDigest?.();
			return;
		}
		if (confirms) setConfirming(true);
		else if (isRelease) setReleasing(true);
		else decide.submit(approveInput);
	};
	useImperativeHandle(
		handleRef,
		() => ({
			approve: () => {
				if (!mayApprove) return;
				if (openedAt && Date.now() - openedAt.current < APPROVE_GUARD_MS) {
					onFlashDigest?.();
					return;
				}
				approve();
			},
			deny: () => {
				if (mayDeny && !decide.isPending) setDenying(true);
			},
		}),
	);

	const stacked = host === "review";
	// What is left of the window: the footer row's first item, in the decision bar and in the sign-in step.
	const timeLeft = left ? (
		<span
			className={cn("mr-auto inline-flex items-center gap-1.5 font-mono text-ui-sm", left.soon ? "text-text-primary" : "text-text-secondary")}
			data-soon={left.soon || undefined}
		>
			{left.soon ? <Clock aria-hidden className="size-3.5" /> : null}
			{t("timeLeft", { time: formatMinutes(Math.max(1, Math.ceil(left.ms / 60_000)), formatLocale) })}
		</span>
	) : null;

	if (!canDecide) {
		const names = sheet.deciders?.names ?? [];
		return (
			<div className="space-y-3" data-decision="cannot-decide">
				<p className="text-ui-md text-text-primary">
					{names.length
						? t("whoCanDecideNames", { access, names: names.join(", "), more: sheet.deciders?.more ?? 0 })
						: t("cannotDecide", { access, project: approval.project_name })}
				</p>
				<LinkCopy href={copyHref} variant="label" />
			</div>
		);
	}

	if (expired) {
		return (
			<div role="status" className="space-y-3" data-decision="expired-while-open">
				<p className="text-ui-md text-text-primary">
					{t("expiredWhileOpen", { at: formatDate(approval.expires_at, "datetime", zone, dateLocale) })}
				</p>
				{onNext ? (
					<Button variant="outline" onClick={onNext}>
						{t("nextRequest")} <KeyCap inButton>J</KeyCap>
					</Button>
				) : null}
			</div>
		);
	}

	if (needsReauth) {
		return (
			<>
				<ReauthCallout signedInAt={signIn.signedInAt} stacked={stacked} onSignIn={goSignIn} timeLeft={timeLeft} />
				<ReauthRefusedDialog open={refusedAtClick} onOpenChange={setRefusedAtClick} onSignIn={goSignIn} />
			</>
		);
	}

	if (denying) {
		return (
			<DenyForm
				requester={approval.requester_name}
				via={via}
				pending={decide.isPending}
				stacked={stacked}
				defaultReason={kept.draft ?? ""}
				onReasonChange={(reason) => {
					reasonRef.current = reason;
				}}
				onBack={() => {
					setDenying(false);
					kept.clear();
				}}
				onSubmit={(reason) => decide.submit({ approvalId: approval.id, decision: "reject", reason })}
			/>
		);
	}

	const block = approveBlock;
	const ledeTags = {
		b: (chunks: React.ReactNode) => <b className="font-medium text-text-primary">{chunks}</b>,
		code: (chunks: React.ReactNode) => <span className="font-mono text-text-primary">{chunks}</span>,
	};
	const subject = approvalSubject(approval);
	// What the destroy removes, from the plan job's counts (a replace removes too).
	const removes = isDestroy ? changedResources(approval.plan_counts) : null;
	const lede = isProjectDelete
		? t.rich("ledeDelete", { ...ledeTags, via, project: approval.project_name, until })
		: isDestroy
			? t.rich("ledeDestroy", { ...ledeTags, via, environment: approval.environment_name ?? "", until })
			: isRelease
				? t.rich("ledeRelease", { ...ledeTags, via, subject })
				: t.rich("ledeDeploy", { ...ledeTags, via, digest: approval.digest_prefix });
	const approveLabel = isProjectDelete
		? t("approveDeleteEllipsis")
		: isDestroy
			? t("approveDestroyEllipsis")
			: isRelease
				? t("approveReleaseEllipsis")
				: decide.isPending && !denying
					? t("approving")
					: t("approveDeploy");

	return (
		<div className="space-y-3" data-decision="pending">
			{refusal && !block ? (
				<Notice
					icon={refusal.code ? REFUSAL_COPY[refusal.code].icon : Info}
					title={refusal.code ? t(`refusal.${REFUSAL_COPY[refusal.code].title}`) : t("uncodedRefusal")}
				>
					{refusal.message}
				</Notice>
			) : null}
			{block ? (
				<Notice id={blockId} icon={blockIcon(block)} title={t(`block.${block.reason}.title`, { via, verb })}>
					{t(`block.${block.reason}.body`, { via, verb })}
					{sheet.blockSince && block.reason !== "self_approval" ? (
						<> {t("blockSince", { since: formatDate(sheet.blockSince, "datetime", zone, dateLocale) })}</>
					) : null}
				</Notice>
			) : null}
			{!block && reviewOnly && sheet.reviewKind ? (
				<p className="text-ui-md text-text-primary" data-review-kind={sheet.reviewKind}>
					{t(`reviewWhy.${sheet.reviewKind}`, { count: FULL_REVIEW_RESOURCE_THRESHOLD })}
				</p>
			) : null}
			{!block ? <p className="text-ui-md text-text-secondary">{lede}</p> : null}
			{isProjectDelete && !block ? (
				<ul className="list-disc space-y-1 pl-5 text-ui-md text-text-secondary">
					<li>{t("deleteBullet1")}</li>
					<li>{t("deleteBullet2")}</li>
					<li>{t("deleteBullet3")}</li>
				</ul>
			) : null}
			{isDestroy && !block ? (
				<ul className="list-disc space-y-1 pl-5 text-ui-md text-text-secondary">
					<li>{t.rich("destroyBullet1", { code: ledeTags.code, environment: approval.environment_name ?? "" })}</li>
					<li>{t("destroyBullet2")}</li>
					<li>{t("destroyBullet3")}</li>
				</ul>
			) : null}
			{/* In the review's narrow box the time left takes its own line and Deny and Approve sit side by
			    side under it, Approve taking the rest (the mockup's review; re-audit 2: they were stacked). */}
			<div className="flex flex-wrap items-center gap-2">
				{stacked ? timeLeft !== null && <div className="basis-full">{timeLeft}</div> : (timeLeft ?? <span className="mr-auto" />)}
				{/* Stacked, the two buttons share one row that never wraps; outside it the wrapper is `contents`. */}
				<div className={stacked ? "flex min-w-0 basis-full gap-2" : "contents"}>
					<Button
						variant="ghost"
						size="lg"
						className={cn(stacked && "shrink-0 px-3")}
						aria-keyshortcuts="d"
						disabled={decide.isPending}
						pending={decide.isPending && decide.variables?.decision === "reject"}
						onClick={() => setDenying(true)}
					>
						{t("deny")} <KeyCap inButton>D</KeyCap>
					</Button>
					{reviewOnly && !block && reviewHref ? (
						<Button size="lg" className={cn(stacked && "min-w-0 flex-1 px-3")} aria-keyshortcuts="Enter" nativeButton={false} render={<Link href={reviewHref} />}>
							{t("openFullReview")} <KeyCap inButton>↵</KeyCap>
						</Button>
					) : (
						<Button
							size="lg"
							className={cn(stacked && "min-w-0 flex-1 px-3")}
							disabled={block !== null || decide.isPending}
							aria-describedby={block ? blockId : undefined}
							pending={decide.isPending && !confirming && !releasing}
							aria-keyshortcuts="a"
							onClick={approve}
						>
							{approveLabel} <KeyCap inButton>A</KeyCap>
						</Button>
					)}
				</div>
			</div>
			{block?.reason === "self_approval" ? <LinkCopy href={copyHref} variant="label" /> : null}
			{isProjectDelete && typedName !== null ? (
				<ConfirmAction
					open={confirming && mayApprove}
					onOpenChange={setConfirming}
					title={t("confirmDeleteTitle", { name: typedName })}
					description={`${t("confirmDeleteDescription", { via, name: typedName, until })} ${t("confirmDigest", { digest: digestGroups(approval.digest_prefix) })}`}
					confirmLabel={t("approveDelete")}
					pendingLabel={t("approving")}
					severity={{
						level: "destroy",
						subject: typedName,
						consequences: [t("deleteConsequence1"), t("deleteConsequence2")],
					}}
					mutation={decide}
					variables={{ ...approveInput, confirmEnvironmentName: typedName }}
				/>
			) : null}
			{isDestroy && typedName !== null ? (
				<ConfirmAction
					open={confirming && mayApprove}
					onOpenChange={setConfirming}
					title={t("confirmDestroyTitle", { name: typedName })}
					description={`${t("confirmDestroyDescription", { via, project: approval.project_name, name: typedName, until })} ${t("confirmDigest", { digest: digestGroups(approval.digest_prefix) })}`}
					confirmLabel={t("approveDestroy")}
					pendingLabel={t("approving")}
					severity={{
						level: "destroy",
						subject: typedName,
						consequences: [
							...(removes !== null ? [t("destroyRemovesCount", { count: removes })] : []),
							t("destroyConsequence1"),
							t("destroyConsequence2"),
						],
					}}
					mutation={decide}
					variables={{ ...approveInput, confirmEnvironmentName: typedName }}
				/>
			) : null}
			{isRelease ? (
				<AlertDialog open={releasing} onOpenChange={(open) => (decide.isPending ? undefined : setReleasing(open))}>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>{t("releaseTitle", { subject })}</AlertDialogTitle>
							<AlertDialogDescription>{t("releaseBody", { via, digest: approval.digest_prefix })}</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel disabled={decide.isPending}>{t("cancel")}</AlertDialogCancel>
							<Button
								autoFocus
								pending={decide.isPending}
								disabled={decide.isPending}
								onClick={() => decide.submit(approveInput)}
							>
								{decide.isPending ? t("approving") : t("approveRelease")}
							</Button>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			) : null}
		</div>
	);
}

/**
 * The deny reason, in place (§5): optional, 500 characters with a counter, shown to the requester and
 * the agent. Focus lands in the field; `⌘↵` sends and `Esc` backs out. Shared by plan approvals and
 * access changes.
 */
export function DenyForm({
	requester,
	via,
	pending,
	stacked = false,
	defaultReason = "",
	onReasonChange,
	onBack,
	onSubmit,
}: {
	requester: string | null;
	via: string;
	pending: boolean;
	stacked?: boolean;
	/** A reason to start from: one kept across a sign-in. */
	defaultReason?: string;
	/** Told each edit of the reason, so it can be kept if the person has to sign in again. */
	onReasonChange?: (reason: string) => void;
	onBack: () => void;
	onSubmit: (reason: string | null) => void;
}) {
	const t = useTranslations("approvals.decision");
	const schema = useMemo(() => denySchema(t("reasonTooLong", { max: REASON_MAX })), [t]);
	const form = useForm<z.infer<ReturnType<typeof denySchema>>>({ resolver: zodResolver(schema), defaultValues: { reason: defaultReason.slice(0, REASON_MAX) } });
	const reasonLength = useWatch({ control: form.control, name: "reason" }).length;
	const submit = form.handleSubmit(({ reason }) => onSubmit(reason.trim() || null));
	return (
		<Form {...form}>
			<form
				onSubmit={submit}
				className="space-y-3"
				aria-label={t("denyFormLabel")}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						onBack();
					} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
						event.preventDefault();
						void submit();
					}
				}}
			>
				<FormField
					control={form.control}
					name="reason"
					render={({ field }) => (
						<FormItem>
							<FormLabel>
								{t("reasonLabel")} <span className="font-normal text-text-tertiary">{t("optional")}</span>
							</FormLabel>
							<FormControl>
								<Textarea
									{...field}
									onChange={(event) => {
										field.onChange(event);
										onReasonChange?.(event.target.value);
									}}
									autoFocus
									maxLength={REASON_MAX}
									rows={3}
									placeholder={t("reasonPlaceholder")}
								/>
							</FormControl>
							<FormDescription className="flex justify-between gap-3">
								<span>{t("reasonShownTo", { requester: requester ?? t("theRequester"), via })}</span>
								<span className="font-mono tabular-nums">
									{reasonLength}/{REASON_MAX}
								</span>
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>
				<div className="flex justify-end gap-2">
					<Button type="button" variant="ghost" disabled={pending} onClick={onBack}>
						{t("back")} <KeyCap inButton>Esc</KeyCap>
					</Button>
					<Button type="submit" className={cn(stacked && "flex-1")} pending={pending} disabled={pending}>
						{pending ? t("denying") : t("denyRequest")} <KeyCap inButton>⌘↵</KeyCap>
					</Button>
				</div>
			</form>
		</Form>
	);
}
