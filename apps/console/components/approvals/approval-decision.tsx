"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The decision sheet's pinned footer (spec §1.4): the decision while a request waits, the outcome once
// it does not. It never scrolls away, and on a phone it is the thumb zone.
//
// THE SERVER DECIDES, THIS ONLY ASKS. `decideApplyApproval` re-checks everything at decision time —
// the session's age, the verb, the status, the expiry, the plan binding and the org's policy — and
// refuses with a sentence for a person. The sheet's read (`approvals.get`) answers the same policy
// question in advance (`approveBlock`), so Approve is disabled with its reason before anyone presses
// it; a stale sheet that is approved anyway is refused by the server and re-read.
//
// HOW A REFUSAL IS SHOWN. The action answers a refusal with the server's sentence AND its
// `ApprovalErrorCode` (lib/approvals/refusal.ts, carried on the result's `code` — #7643), so this
// footer names the refusal from the code ({@link REFUSAL_COPY}) and shows the server's sentence under
// it verbatim. An old sign-in (`reauthentication_required`) offers "Sign in again" at once. The
// refusal invalidates the sheet's read, and the re-read then shows the state the request is in now:
// decided by someone else, expired or replaced → the outcome; the policy changed → the Blocked alert,
// which takes the refusal's place. Nothing is inferred from the re-read any more: before #7643 the
// result carried no code, and the sign-in case was deduced by elimination.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate } from "@repo/format";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Textarea } from "@repo/ui/textarea";
import { Check, Clock, Info, Link2, Lock, LogIn, Power } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { decideApplyApproval } from "@/app/server/actions/approvals";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useSecondsClock } from "@/components/jobs/columns";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ApproveBlock } from "@/lib/approvals/decidable";
import { approvalVerb } from "@/lib/approvals/policy";
import { type ApprovalErrorCode, isApprovalErrorCode } from "@/lib/approvals/refusal";
import { authClient } from "@/lib/auth/client";
import { signInHref } from "@/lib/auth/sign-in-href";
import { orpc } from "@/lib/rpc/client";
import type { ApprovalSheet } from "@/lib/rpc/procedures/approvals";
import { remainingAt } from "./approval-countdown";
import { useLocale, useTranslations } from "next-intl";
import { dateLocaleFor } from "@/i18n/locales";
import { approvalSubject, OPERATION_VERB, requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";

/** The longest deny reason the server stores (`DECISION_REASON_MAX`). */
const REASON_MAX = 500;

/** The deny form: an optional reason. */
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
};

/** The title for a refusal that carried no approval code (an older server, or not the engine's own). */

/** The title and body of an Approve block, in the sheet's words (spec §1.4, the Blocked states). */
function blockCopy(block: ApproveBlock): { key: ApproveBlock["reason"]; icon: typeof Lock } {
	switch (block.reason) {
		case "agent_access_disabled":
			return { key: block.reason, icon: Power };
		case "agents_not_on_production":
			return { key: block.reason, icon: Lock };
		case "client_not_allowed":
			return { key: block.reason, icon: Lock };
		case "self_approval":
			return { key: block.reason, icon: Info };
	}
}

/** An inline alert: a title, a sentence, and an icon. */
function Notice({ icon: Icon, title, children }: { icon: typeof Lock; title: string; children: React.ReactNode }) {
	return (
		<Alert>
			<Icon aria-hidden />
			<AlertTitle>{title}</AlertTitle>
			<AlertDescription>{children}</AlertDescription>
		</Alert>
	);
}

/** Signs the person out and sends them to sign in, coming back to this same sheet. */
async function signInAgain(): Promise<void> {
	const here = `${window.location.pathname}${window.location.search}`;
	try {
		await authClient.signOut();
	} finally {
		window.location.assign(signInHref(here));
	}
}

/** The props every footer state reads. */
export interface ApprovalDecisionProps {
	sheet: ApprovalSheet;
	orgSlug: string;
	/** The signed-in person's id, to say "You approved this". */
	viewerId: string | null;
	/** Copies the sheet's link (the header's button, offered again for a teammate). */
	onCopyLink: () => void;
}

/**
 * The footer: the outcome when the request is no longer waiting; otherwise the decision — Deny and
 * Approve, the deny reason form, the destroy confirmation, a policy block, or a refusal.
 */
export function ApprovalDecision(props: ApprovalDecisionProps) {
	return props.sheet.approval.status === "pending" ? <PendingDecision {...props} /> : <Outcome {...props} />;
}

/** The footer of a request that is still waiting. */
function PendingDecision({ sheet, orgSlug, onCopyLink }: ApprovalDecisionProps) {
	const { approval, canDecide, approveBlock } = sheet;
	const t = useTranslations("approvals.decision");
	const words = useApprovalWords();
	const dateLocale = dateLocaleFor(useLocale());
	const via = requesterName(approval, words);
	// The sentence's verb, and the permission a decider needs: `destroy` for a project delete (#8877).
	// The verb goes to the messages as its English key; each language words it with a select.
	const verb = OPERATION_VERB[approval.operation];
	const access = approvalVerb(approval.operation);
	const isDestroy = approval.operation === "destroy";
	const isProjectDelete = approval.operation === "delete_project";
	// What the person types to approve: the environment's name for a destroy, the project's for a delete.
	const typedName = isProjectDelete ? approval.project_name : approval.environment_name;
	const confirms = (isDestroy || isProjectDelete) && typedName !== null;
	const now = useSecondsClock();
	const left = now === null ? null : remainingAt(approval.expires_at, now);
	const until = formatDate(approval.expires_at, "time", undefined, dateLocale);

	const [denying, setDenying] = useState(false);
	const [confirming, setConfirming] = useState(false);
	// The last refusal: the server's sentence, and its code when it carried an approval code.
	const [refusal, setRefusal] = useState<{ message: string; code: ApprovalErrorCode | null } | null>(null);

	const decide = useActionMutation(decideApplyApproval, {
		invalidates: [orpc.approvals.key()],
		onRefusal: (error) => {
			setRefusal({ message: error.message, code: isApprovalErrorCode(error.code) ? error.code : null });
			setConfirming(false);
			setDenying(false);
		},
	});

	const schema = useMemo(() => denySchema(t("reasonTooLong", { max: REASON_MAX })), [t]);
	const form = useForm<z.infer<ReturnType<typeof denySchema>>>({ resolver: zodResolver(schema), defaultValues: { reason: "" } });

	if (!canDecide) {
		return (
			<div className="space-y-3">
				<p className="text-ui-md text-text-primary">
					{t("cannotDecide", { access, project: approval.project_name })}
				</p>
				<Button variant="outline" className="w-full" onClick={onCopyLink}>
					<Link2 aria-hidden />
					{t("copyForTeammate")}
				</Button>
			</div>
		);
	}

	if (refusal?.code === "reauthentication_required") {
		const copy = REFUSAL_COPY.reauthentication_required;
		return (
			<div className="space-y-3">
				<Notice icon={copy.icon} title={t(`refusal.${copy.title}`)}>
					{refusal.message} {t("reauthBody")}
				</Notice>
				<Button size="lg" className="w-full" onClick={() => void signInAgain()}>
					<LogIn aria-hidden />
					{t("signInAgain")}
				</Button>
			</div>
		);
	}

	if (denying) {
		const submit = form.handleSubmit(({ reason }) => {
			decide.submit({ approvalId: approval.id, decision: "reject", reason: reason.trim() || null });
		});
		return (
			<Form {...form}>
				<form onSubmit={submit} className="space-y-3" aria-label={t("denyFormLabel")}>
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
										maxLength={REASON_MAX}
										rows={3}
										placeholder={t("reasonPlaceholder")}
									/>
								</FormControl>
								<FormDescription>
									{t("reasonShownTo", { requester: approval.requester_name ?? t("theRequester"), via })}
								</FormDescription>
								<FormMessage />
							</FormItem>
						)}
					/>
					<div className="flex justify-end gap-2">
						<Button type="button" variant="ghost" disabled={decide.isPending} onClick={() => setDenying(false)}>
							{t("back")}
						</Button>
						<Button type="submit" disabled={decide.isPending} aria-busy={decide.isPending || undefined}>
							{decide.isPending ? t("denying") : t("denyRequest")}
						</Button>
					</div>
				</form>
			</Form>
		);
	}

	const block = approveBlock ? blockCopy(approveBlock) : null;
	const ledeTags = {
		b: (chunks: React.ReactNode) => <b className="text-text-primary">{chunks}</b>,
		code: (chunks: React.ReactNode) => <span className="font-mono text-text-primary">{chunks}</span>,
	};
	const lede = isProjectDelete
		? t.rich("ledeDelete", { ...ledeTags, via, project: approval.project_name, until })
		: isDestroy
			? t.rich("ledeDestroy", { ...ledeTags, via, environment: approval.environment_name ?? "", until })
			: t.rich("ledeDeploy", { ...ledeTags, via, environment: approval.environment_name ?? "", until });

	return (
		<div className="space-y-3">
			{refusal && !block ? (
				<Notice
					icon={refusal.code ? REFUSAL_COPY[refusal.code].icon : Info}
					title={refusal.code ? t(`refusal.${REFUSAL_COPY[refusal.code].title}`) : t("uncodedRefusal")}
				>
					{refusal.message}
				</Notice>
			) : null}
			{block ? (
				<Notice icon={block.icon} title={t(`block.${block.key}.title`, { via, verb })}>
					{t(`block.${block.key}.body`, { via, verb })}
				</Notice>
			) : null}
			{left?.soon && !block ? (
				<Notice icon={Clock} title={t("soonTitle")}>
					{t("soonBody", { until, via })}
				</Notice>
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
			<div className="grid grid-cols-2 gap-2">
				<Button variant="outline" size="lg" disabled={decide.isPending} onClick={() => setDenying(true)}>
					{t("deny")}
				</Button>
				<Button
					size="lg"
					disabled={block !== null || decide.isPending}
					aria-busy={(decide.isPending && !confirming) || undefined}
					onClick={() => (confirms ? setConfirming(true) : decide.submit({ approvalId: approval.id, decision: "approve" }))}
				>
					{confirms ? null : <Check aria-hidden />}
					{isProjectDelete
						? t("approveDeleteEllipsis")
						: isDestroy
							? t("approveDestroyEllipsis")
							: decide.isPending
								? t("approving")
								: t("approveDeploy")}
				</Button>
			</div>
			{approveBlock?.reason === "self_approval" ? (
				<Button variant="ghost" className="w-full" onClick={onCopyLink}>
					<Link2 aria-hidden />
					{t("copyForTeammate")}
				</Button>
			) : null}
			<p className="text-ui-sm text-text-tertiary">
				{t.rich("whoDecides", {
					access,
					project: approval.project_name,
					link: (chunks) => (
						<Link className="underline underline-offset-2" href={`/${orgSlug}/~/settings/activity`}>
							{chunks}
						</Link>
					),
				})}
			</p>
			{isProjectDelete && typedName !== null ? (
				<ConfirmAction
					open={confirming}
					onOpenChange={setConfirming}
					title={t("confirmDeleteTitle", { name: typedName })}
					description={t("confirmDeleteDescription", { via, name: typedName, until })}
					confirmLabel={t("approveDelete")}
					pendingLabel={t("approving")}
					severity={{
						level: "destroy",
						subject: typedName,
						consequences: [t("deleteConsequence1"), t("deleteConsequence2")],
					}}
					mutation={decide}
					variables={{ approvalId: approval.id, decision: "approve", confirmEnvironmentName: typedName }}
				/>
			) : null}
			{isDestroy && typedName !== null ? (
				<ConfirmAction
					open={confirming}
					onOpenChange={setConfirming}
					title={t("confirmDestroyTitle", { name: typedName })}
					description={t("confirmDestroyDescription", { via, project: approval.project_name, name: typedName, until })}
					confirmLabel={t("approveDestroy")}
					pendingLabel={t("approving")}
					severity={{
						level: "destroy",
						subject: typedName,
						consequences: [t("destroyConsequence1"), t("destroyConsequence2")],
					}}
					mutation={decide}
					variables={{ approvalId: approval.id, decision: "approve", confirmEnvironmentName: typedName }}
				/>
			) : null}
		</div>
	);
}

/** The footer of a request that is no longer waiting: how it ended. Announced when it changes. */
function Outcome({ sheet, orgSlug, viewerId }: ApprovalDecisionProps) {
	const { approval } = sheet;
	const t = useTranslations("approvals.outcomeText");
	const words = useApprovalWords();
	const dateLocale = dateLocaleFor(useLocale());
	const via = requesterName(approval, words);
	const at = (iso: string | null) => (iso ? formatDate(iso, "time", undefined, dateLocale) : t("earlierTime"));
	const isYou = approval.approver_user_id !== null && approval.approver_user_id === viewerId;
	const approver = isYou ? t("you") : (approval.approver_name ?? t("aTeammate"));
	const approverAfter = isYou ? t("youLower") : approver;
	// Whether the reader decided it: Bulgarian conjugates the verb for a formal „Вие“ („одобрихте“), so
	// the sentence selects on this rather than taking "you" as a third-person subject.
	const self = isYou ? "yes" : "no";
	const subject = approvalSubject(approval);
	const action =
		approval.operation === "delete_project"
			? t("actionDelete", { project: approval.project_name })
			: approval.operation === "destroy"
				? t("actionDestroy", { subject })
				: approval.operation === "release"
					? t("actionRelease", { subject })
					: t("actionDeploy");
	const until = formatDate(approval.expires_at, "time", undefined, dateLocale);

	let body: React.ReactNode;
	let sub: React.ReactNode = null;
	let extra: React.ReactNode = null;
	switch (approval.status) {
		case "approved":
			body = t("approvedBody", { self, approver, at: at(approval.decided_at), via, action, until });
			sub = t("approvedSub", { until });
			break;
		case "consumed":
			body =
				approval.operation === "delete_project"
					? t("consumedDelete", { approver: approverAfter, at: at(approval.decided_at), project: approval.project_name })
					: approval.operation === "release"
						? t("consumedRelease", { approver: approverAfter, at: at(approval.decided_at), subject })
						: t("consumedRun", { approver: approverAfter, at: at(approval.decided_at), operation: approval.operation });
			sub =
				approval.operation === "delete_project"
					? t("onceDelete")
					: approval.operation === "release"
						? t("onceRelease")
						: t("onceRun");
			extra = approval.consumed_job_id ? (
				<Button
					variant="outline"
					className="w-full"
					nativeButton={false}
					render={<Link href={`/${orgSlug}/~/jobs/${approval.consumed_job_id}`} />}
				>
					{t.rich("openJob", {
						operation: approval.operation,
						id: approval.consumed_job_id.slice(0, 8),
						code: (chunks) => <span className="font-mono">{chunks}</span>,
					})}
				</Button>
			) : null;
			break;
		case "rejected":
			body = t("deniedBody", { self, approver, at: at(approval.decided_at) });
			extra = approval.decision_reason ? (
				<figure className="rounded-md border border-dashed p-3">
					<figcaption className="font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">
						{t("reasonFrom", { approver: approverAfter })}
					</figcaption>
					<blockquote className="mt-1 whitespace-pre-wrap break-words text-ui-md text-text-primary">
						{approval.decision_reason}
					</blockquote>
				</figure>
			) : null;
			break;
		case "expired":
			body = approval.approver_user_id
				? t("expiredApproved", { self, approver, until })
				: t("expiredUndecided", { until });
			sub = t("expiredSub", { via });
			break;
		case "superseded":
			body =
				approval.operation === "delete_project"
					? t("supersededDelete", { project: approval.project_name })
					: t("supersededPlan", { subject });
			sub = t("supersededSub", { via });
			break;
		case "pending":
			body = null;
	}
	return (
		<div aria-live="polite" className="space-y-2" data-outcome={approval.status}>
			<p className="text-ui-md text-text-primary">{body}</p>
			{sub ? <p className="text-ui-sm text-text-secondary">{sub}</p> : null}
			{extra}
		</div>
	);
}
