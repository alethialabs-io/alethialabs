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

import { formatRelative } from "@repo/format";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@repo/ui/tabs";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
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
import { ApprovalStatusBadge, RequesterMark } from "./approval-marks";
import { bandOf, ReadStates, UUID, useExpiryReread, useRaced } from "./approval-pane";
import { ApprovalTimeline } from "./approval-timeline";
import { requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import { ApprovalsKeys } from "./approvals-keys";
import { LinkCopy, type LinkCopyHandle } from "./link-copy";
import { personInSentence } from "./approval-person";
import { APPROVAL_REVIEW_MEASURE } from "./layout";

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
	const { approval } = data;
	const t = useTranslations("approvals.review");
	const tp = useTranslations("approvals.pane");
	const tl = useTranslations("approvals.timeline");
	const words = useApprovalWords();
	const formatLocale = useFormatLocale();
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
					className="flex items-center gap-2 rounded-md bg-foreground px-4 py-2 font-mono text-ui-xs uppercase tracking-wide text-background"
				>
					<AlertTriangle aria-hidden className="size-3.5" />
					{band === "destroy" ? tp("bandDestroy") : tp("bandProduction")}
				</div>
			) : null}
			<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
				<p className="flex min-w-0 flex-wrap items-center gap-2 text-ui-md text-text-secondary">
					<ApprovalStatusBadge status={approval.status} />
					<RequesterMark approval={approval} />
					{tp("requestedBy", { when: formatRelative(approval.created_at, undefined, formatLocale), who, through: via })}
				</p>
				<div className="flex items-center gap-1">
					<LinkCopy href={inboxHref} handleRef={copyRef} />
					<ApprovalsKeys open={keysOpen} onOpenChange={setKeysOpen} />
				</div>
			</div>
			{raced ? <RacedNotice approver={approval.approver_name} at={approval.decided_at} status={approval.status} /> : null}
			<div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
				<Tabs value={tab} onValueChange={(next) => openTab(tabOf(String(next)))}>
					<TabsList aria-label={t("tabsLabel")}>
						<TabsTrigger value="conversation">{tl("tab")}</TabsTrigger>
						<TabsTrigger value="changes">{t("tabChanges")}</TabsTrigger>
						{checkable ? <TabsTrigger value="checks">{t("tabChecks")}</TabsTrigger> : null}
					</TabsList>
					<TabsContent value="conversation" className="pt-4">
						<ApprovalTimeline approval={approval} orgSlug={orgSlug} viewerId={viewerId} fresh={raced} onTab={openTab} />
					</TabsContent>
					<TabsContent value="changes" className="pt-4">
						<ApprovalChangesFull approval={approval} orgSlug={orgSlug} />
					</TabsContent>
					{checkable ? (
						<TabsContent value="checks" className="pt-4">
							<ApprovalChecks sheet={data} />
						</TabsContent>
					) : null}
				</Tabs>
				<aside className="space-y-4" aria-label={t("sideLabel")}>
					{pending ? (
						<section aria-label={t("readinessTitle")} className={cn("space-y-4 rounded-md border bg-surface p-4", band && "border-foreground")}>
							<Readiness data={data} />
							<ApprovalDigest
								prefix={approval.digest_prefix}
								via={via}
								pending
								canDecide={data.canDecide}
								requesterName={approval.requester_name}
								secondPerson={data.reviewKind === "second_person"}
								flash={flash}
							/>
							<div role="group" aria-label={tp("decision")} data-slot="approval-decision">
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

/** What to know before approving, one row each: verification, removes / replaces, a destroy, the rules. */
function Readiness({ data }: { data: ApprovalSheet }) {
	const t = useTranslations("approvals.review");
	const { approval } = data;
	const counts = approval.plan_counts;
	const total = changedResources(counts);
	const rows: { key: string; term: string; value: string; marked: boolean }[] = [];
	if (approval.operation === "deploy" || approval.operation === "destroy") {
		const verdict = approval.verify_verdict ?? "not_evaluable";
		rows.push({
			key: "verification",
			term: t("ready.verification"),
			value: t(`verdict.${verdict === "pass" || verdict === "warn" || verdict === "fail" ? verdict : "not_evaluable"}`),
			marked: verdict === "warn" || verdict === "fail",
		});
	}
	if (approval.operation === "deploy" && counts) {
		rows.push({
			key: "removes",
			term: t("ready.removes"),
			value: t("ready.removesValue", { removes: counts.delete, replaces: counts.replace }),
			marked: counts.delete + counts.replace > 0,
		});
	}
	if (approval.operation === "destroy") {
		rows.push({ key: "destroy", term: t("ready.destroy"), value: total !== null ? t("ready.destroyCount", { count: total }) : t("ready.destroyAll"), marked: true });
	}
	if (approval.operation === "delete_project") {
		rows.push({ key: "destroy", term: t("ready.destroy"), value: t("ready.deleteProject"), marked: true });
	}
	rows.push({
		key: "rules",
		term: t("ready.rules"),
		value: data.reviewKind === "second_person" ? t("ready.rulesSecond") : data.approveBlock ? t("ready.rulesBlocked") : t("ready.rulesNone"),
		marked: data.reviewKind === "second_person" || data.approveBlock !== null,
	});
	return (
		<dl className="space-y-2 text-ui-sm" aria-label={t("readinessTitle")}>
			{rows.map((r) => (
				<div key={r.key} className="flex items-baseline justify-between gap-3" data-ready={r.key} data-marked={r.marked || undefined}>
					<dt className="text-text-secondary">{r.term}</dt>
					<dd className={cn("text-right", r.marked ? "font-medium text-text-primary" : "text-text-primary")}>{r.value}</dd>
				</div>
			))}
		</dl>
	);
}
