"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FULL REVIEW (approvals final design 2026-12-26 §2–§3, founder approval of the same day): one
// request on its own page, `/{org}/~/approvals/<id>`. It is where a destroy or project delete, a plan
// over 25 resources and a production second-person review are approved, and it opens every other
// request too. The breadcrumb names the request, so the page has no title (CLAUDE.md §6).
//
// The same pieces as the inbox pane, in their complete form, on the left: the Conversation tab (what
// happened, in order, with the agent's note as its first event — for a decided request it IS the
// record), the Changes tab (every resource and its attribute diff) and the Checks tab (every control,
// the cost, the organization's rules). On the right, in view on every tab: the readiness box (what to
// know before approving, the digest, and `ApprovalDecision host="review"`), or the digest once decided. Its approve carries the review's acknowledgement (`fullReview`), which the server
// requires for the requests above (lib/approvals/decide.ts).
//
// URL state: `?tab=changes|checks` (Conversation is the default), and `?confirm=destroy` while the typed destroy confirmation is open
// (a reload reopens it; it never submits on its own).

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@repo/ui/tabs";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Check } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useViewer } from "@/components/providers/viewer-provider";
import { approvalsPath } from "@/lib/approvals/paths";
import { changedResources } from "@/lib/approvals/review-kind";
import { hrefWithParamPatch } from "@/lib/query/view-url-params";
import { orpc } from "@/lib/rpc/client";
import type { ApprovalSheet } from "@/lib/rpc/procedures/approvals";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import {
	SHORTCUT_APPROVALS_APPROVE,
	SHORTCUT_APPROVALS_COPY,
	SHORTCUT_APPROVALS_DENY,
	SHORTCUT_APPROVALS_HELP,
} from "@/lib/shortcuts/registry";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";
import { RacedNotice } from "./access-change-pane";
import { ApprovalChangesFull } from "./approval-changes-full";
import { ApprovalChecks } from "./approval-checks";
import { ApprovalDecision, type DecisionHandle } from "./approval-decision";
import { ApprovalDigest } from "./approval-digest";
import { planFactsOf } from "./approval-sections";
import { ApprovalStatusBadge, RequesterMark } from "./approval-marks";
import { ReadStates, UUID, useExpiryReread, useRaced } from "./approval-pane";
import { bandOf } from "./review-opening-model";
import { ApprovalTimeline } from "./approval-timeline";
import { OPERATION_VERB, requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import { ApprovalsKeys } from "./approvals-keys";
import { LinkCopy, type LinkCopyHandle } from "./link-copy";
import { personInSentence } from "./approval-person";
import { useRelativeTime } from "@/components/time/relative-time";
import { APPROVAL_REVIEW_MEASURE, DIGEST_IN_BOX, REVIEW_GRID } from "./layout";

/** The review's tabs; the first is the default and is left out of the URL. */
const REVIEW_TABS = ["conversation", "changes", "checks"] as const;
type ReviewTab = (typeof REVIEW_TABS)[number];

/** The URL's tab, or the default. */
function tabOf(value: string | null): ReviewTab {
	return REVIEW_TABS.find((t) => t === value) ?? "conversation";
}

/** The full review of approval `approvalId`. */
export function ApprovalReview({ approvalId, orgSlug }: { approvalId: string; orgSlug: string }) {
	const valid = UUID.test(approvalId);
	const read = useQuery({
		...orpc.approvals.get.queryOptions({ input: { id: approvalId } }),
		enabled: valid,
		retry: retryUnlessRefused,
		refetchOnWindowFocus: true,
	});
	const data = read.data;
	const { raced, markDecided } = useRaced(approvalId, data?.approval.status);
	useExpiryReread(data?.approval.status === "pending" ? data.approval.expires_at : null);
	if (!valid || !data) return <ReadStates valid={valid} error={read.error} refetch={() => void read.refetch()} />;
	return <Review data={data} orgSlug={orgSlug} raced={raced} onDecided={markDecided} />;
}

/** The loaded review. */
function Review({ data, orgSlug, raced, onDecided }: { data: ApprovalSheet; orgSlug: string; raced: boolean; onDecided: () => void }) {
	const rel = useRelativeTime();
	const { approval } = data;
	const t = useTranslations("approvals.review");
	const tp = useTranslations("approvals.pane");
	const tl = useTranslations("approvals.timeline");
	const words = useApprovalWords();
	const { viewer } = useViewer();
	const viewerId = viewer?.id ?? null;
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	// A release changes nothing in the cloud, so it has nothing to check.
	const checkable = approval.operation !== "release";
	const urlTab = tabOf(searchParams.get("tab"));
	const tab = urlTab === "checks" && !checkable ? "conversation" : urlTab;
	const confirmOpen = searchParams.get("confirm") === "destroy";
	const pending = approval.status === "pending";
	const via = requesterName(approval, words);
	const band = bandOf(data);
	const who = personInSentence({ userId: approval.requester_user_id, name: approval.requester_name }, viewerId, { you: tp("you"), fallback: tp("unknownPerson") });
	// The inbox with this request open, for "Copy link" and the breadcrumb's way back.
	const inboxHref = approvalsPath(orgSlug, approval.id);

	const decisionRef = useRef<DecisionHandle>(null);
	const copyRef = useRef<LinkCopyHandle>(null);
	const [keysOpen, setKeysOpen] = useState(false);
	const [flash, setFlash] = useState(false);
	const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (flashTimer.current) clearTimeout(flashTimer.current);
	}, []);
	const flashDigest = () => {
		setFlash(true);
		if (flashTimer.current) clearTimeout(flashTimer.current);
		flashTimer.current = setTimeout(() => setFlash(false), 600);
	};

	/** Writes view params, leaving every other param alone. */
	const patchUrl = (patch: Record<string, string | null>) =>
		router.replace(hrefWithParamPatch(pathname, searchParams.toString(), patch), { scroll: false });
	/** Opens a tab; the default one leaves the URL. */
	const openTab = (next: ReviewTab) => patchUrl({ tab: next === "conversation" ? null : next });

	useShortcut(SHORTCUT_APPROVALS_APPROVE, () => decisionRef.current?.approve());
	useShortcut(SHORTCUT_APPROVALS_DENY, () => decisionRef.current?.deny());
	useShortcut(SHORTCUT_APPROVALS_COPY, () => copyRef.current?.copy());
	useShortcut(SHORTCUT_APPROVALS_HELP, () => setKeysOpen(true));

	return (
		<div className={cn("space-y-4", APPROVAL_REVIEW_MEASURE)} data-testid="approval-review" data-status={approval.status}>
			{band ? (
				<div
					data-band={band}
					className="flex items-center gap-2 rounded-md bg-foreground px-6 py-[7px] font-mono text-ui-xs uppercase tracking-wide text-background"
				>
					<AlertTriangle aria-hidden className="size-3.5" />
					{band === "destroy" ? tp("bandDestroy") : tp("bandProduction")}
				</div>
			) : null}
			{/* The meta row (approvals mockup `.rv-meta`, fidelity audit APR-6): the standing as a pill, the
			    requester's mark, "Claude Code for Dana Petrova · 9 min ago", and Copy link as words. */}
			<div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
				<p className="flex min-w-0 flex-wrap items-center gap-2 text-ui-md text-text-secondary">
					<ApprovalStatusBadge status={approval.status} pill />
					<RequesterMark approval={approval} />
					<span>
						{t.rich("meta", {
							via,
							who,
							when: rel(approval.created_at),
							b: (chunks) => <b className="font-medium text-text-primary">{chunks}</b>,
						})}
					</span>
				</p>
				<div className="ml-auto flex items-center gap-1">
					<LinkCopy href={inboxHref} handleRef={copyRef} variant="text" />
					<ApprovalsKeys open={keysOpen} onOpenChange={setKeysOpen} />
				</div>
			</div>
			{raced ? <RacedNotice approver={approval.approver_name} at={approval.decided_at} status={approval.status} /> : null}
			<div className={cn("grid items-start gap-6", REVIEW_GRID)}>
				<Tabs value={tab} onValueChange={(next) => openTab(tabOf(String(next)))}>
					{/* Underline tabs, as the Jobs pane draws them (fidelity audit APR-5): one tab vocabulary. */}
					<div className="border-b">
						<TabsList variant="line" className="-mb-px" aria-label={t("tabsLabel")}>
							<TabsTrigger value="conversation">{tl("tab")}</TabsTrigger>
							<TabsTrigger value="changes">{t("tabChanges")}</TabsTrigger>
							{checkable ? <TabsTrigger value="checks">{t("tabChecks")}</TabsTrigger> : null}
						</TabsList>
					</div>
					<TabsContent value="conversation" className="pt-3">
						<ApprovalTimeline approval={approval} orgSlug={orgSlug} viewerId={viewerId} fresh={raced} onTab={openTab} />
					</TabsContent>
					<TabsContent value="changes" className="pt-3">
						<ApprovalChangesFull approval={approval} orgSlug={orgSlug} />
					</TabsContent>
					{checkable ? (
						<TabsContent value="checks" className="pt-3">
							<ApprovalChecks sheet={data} />
						</TabsContent>
					) : null}
				</Tabs>
				<aside className="space-y-4" aria-label={t("sideLabel")}>
					{pending ? (
						<section aria-label={t("readinessTitle")} className="overflow-hidden rounded-lg border border-border-strong bg-surface">
							<Readiness data={data} onTab={openTab} />
							<ApprovalDigest
								prefix={approval.digest_prefix}
								via={via}
								pending
								canDecide={data.canDecide}
								requesterName={approval.requester_name}
								secondPerson={data.reviewKind === "second_person"}
								flash={flash}
								className={DIGEST_IN_BOX}
							/>
							<div role="group" aria-label={tp("decision")} data-slot="approval-decision" className="border-t bg-background px-4 py-3.5">
								<ApprovalDecision
									sheet={data}
									orgSlug={orgSlug}
									host="review"
									copyHref={inboxHref}
									handleRef={decisionRef}
									onFlashDigest={flashDigest}
									onDecided={onDecided}
									confirm={{ open: confirmOpen, onOpenChange: (open) => patchUrl({ confirm: open ? "destroy" : null }) }}
								/>
							</div>
						</section>
					) : (
						// Decided: the Conversation tab is the record (who, when, the reason, the run); the side keeps
						// the digest the request was bound to.
						<>
							<ApprovalDigest
								prefix={approval.digest_prefix}
								via={via}
								pending={false}
								canDecide={data.canDecide}
								requesterName={approval.requester_name}
								secondPerson={false}
							/>
						</>
					)}
				</aside>
			</div>
		</div>
	);
}

/** A readiness row's mark: done (filled check), worth a look (outlined "!"), or refused (empty outline). */
function ReadyMark({ tone }: { tone: "ok" | "warn" | "no" }) {
	return (
		<span
			aria-hidden
			data-tone={tone}
			className={cn(
				"mt-px inline-flex size-[18px] shrink-0 items-center justify-center rounded-full text-ui-2xs font-semibold",
				tone === "ok" && "bg-foreground text-background",
				tone === "warn" && "border-[1.5px] border-text-primary text-text-primary",
				tone === "no" && "border-[1.5px] border-border-strong",
			)}
		>
			{tone === "ok" ? <Check className="size-[11px]" strokeWidth={3} /> : tone === "warn" ? "!" : null}
		</span>
	);
}

/** One readiness row: its mark, the sentence, and the tab it points at. */
interface ReadyRow {
	key: string;
	tone: "ok" | "warn" | "no";
	sentence: ReactNode;
	tab?: ReviewTab;
}

/**
 * What to know before approving (approvals mockup `.mbox`, fidelity audit APR-4): a heading that says
 * where the decision stands, then one sentence per fact, each with a link to the tab that backs it —
 * verification, what it removes or replaces, a destroy, and the rules.
 */
function Readiness({ data, onTab }: { data: ApprovalSheet; onTab: (tab: ReviewTab) => void }) {
	const t = useTranslations("approvals.review");
	const td = useTranslations("approvals.decision");
	const words = useApprovalWords();
	const { approval } = data;
	const counts = approval.plan_counts;
	const total = changedResources(counts);
	// The control count is the plan job's own verification report; the Checks tab reads the same query.
	const plan = useQuery({
		...orpc.jobs.planResult.queryOptions({ input: { id: approval.plan_job_id ?? "" } }),
		enabled: approval.plan_job_id !== null,
		retry: retryUnlessRefused,
	});
	const controls = plan.data ? planFactsOf(plan.data.execution_metadata).controls : null;
	const via = requesterName(approval, words);
	const b = (chunks: ReactNode) => <b className="font-medium text-text-primary">{chunks}</b>;
	const block = data.approveBlock;
	const head = !data.canDecide
		? t("ready.head.noAccess")
		: block?.reason === "self_approval"
			? t("ready.head.self")
			: block
				? t("ready.head.blocked")
				: data.reviewKind === "second_person"
					? t("ready.head.second")
					: t("ready.head.ready");
	const rows: ReadyRow[] = [];
	if (approval.operation === "deploy" || approval.operation === "destroy") {
		const verdict = approval.verify_verdict ?? "not_evaluable";
		rows.push(
			verdict === "pass"
				? { key: "verification", tone: "ok", tab: "checks", sentence: controls ? t.rich("ready.verifyPassControls", { b, count: controls }) : t.rich("ready.verifyPass", { b }) }
				: verdict === "warn"
					? { key: "verification", tone: "warn", tab: "checks", sentence: t.rich("ready.verifyWarn", { b, count: Math.max(1, approval.verify_warnings) }) }
					: verdict === "fail"
						? { key: "verification", tone: "no", tab: "checks", sentence: t.rich("ready.verifyFail", { b }) }
						: { key: "verification", tone: "no", tab: "checks", sentence: t.rich("ready.verifyNone", { b }) },
		);
	}
	if (approval.operation === "deploy" && counts && counts.delete + counts.replace > 0) {
		rows.push({
			key: "removes",
			tone: "warn",
			tab: "changes",
			sentence:
				counts.delete > 0 && counts.replace > 0
					? t.rich("ready.removesAndReplaces", { b, removes: counts.delete, replaces: counts.replace })
					: counts.delete > 0
						? t.rich("ready.removesOnly", { b, count: counts.delete })
						: t.rich("ready.replacesOnly", { b, count: counts.replace }),
		});
	}
	if (approval.operation === "destroy") {
		rows.push({ key: "destroy", tone: "warn", tab: "changes", sentence: total !== null ? t.rich("ready.destroyCount", { b, count: total }) : t.rich("ready.destroyAll", { b }) });
	}
	if (approval.operation === "delete_project") {
		rows.push({ key: "destroy", tone: "warn", sentence: t.rich("ready.deleteProject", { b }) });
	}
	rows.push(
		block && block.reason !== "self_approval"
			? { key: "rules", tone: "no", sentence: b(td(`block.${block.reason}.title`, { via, verb: OPERATION_VERB[approval.operation] })) }
			: block?.reason === "self_approval"
				? { key: "rules", tone: "warn", sentence: t.rich("ready.rulesSelf", { b }) }
				: data.reviewKind === "second_person"
					? { key: "rules", tone: "ok", sentence: t.rich("ready.rulesSecond", { b }) }
					: { key: "rules", tone: "ok", sentence: t.rich("ready.rulesNone", { b }) },
	);
	return (
		<div data-slot="readiness">
			<p className="px-4 py-3.5 text-ui-lg font-medium text-text-primary" data-ready="head">
				{head}
			</p>
			<ul aria-label={t("readinessTitle")}>
				{rows.map((r) => (
					<li
						key={r.key}
						className="flex items-start gap-2.5 border-t px-4 py-[11px] text-ui-md leading-[1.45] text-text-secondary"
						data-ready={r.key}
						data-marked={r.tone !== "ok" || undefined}
					>
						<ReadyMark tone={r.tone} />
						<span className="min-w-0">
							{r.sentence}
							{r.tab ? (
								<>
									{" "}
									<button type="button" className="text-text-primary underline underline-offset-2" onClick={() => onTab(r.tab ?? "conversation")}>
										{r.tab === "checks" ? t("tabChecks") : t("tabChanges")}
									</button>
								</>
							) : null}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}
