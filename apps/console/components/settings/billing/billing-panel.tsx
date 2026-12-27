"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Billing page — the authored claude.ai/design panel composed from the shared
// settings primitives (shadcn + Tailwind tokens; no CSS module): a current-plan card (with
// one AI-tier row that links to Usage), payment methods + billing details (two-column),
// plan-history timeline, transaction history, and invoices. A Hobby→Pro upgrade opens the
// shared in-place UpgradeOrgSheet (via useUpgradeSheet) rather than an inline plan dialog;
// cancel/resume + saved cards + invoices are all in-app.
//
// #6133 (design decision A): Billing is the page for MONEY INSTRUMENTS. The AI plan, its meters,
// credits and the admin spend limits all live on the Usage page, beside the runner hard cap, which
// is the same kind of control. Billing states the AI tier as one fact on the plan card and links
// there; it never renders the AI card itself, so the spend limits have exactly one home. The
// "cloud-resource spend is billed separately" note is Usage's too: there it is the footnote of the
// cloud-spend figure, and on this card it qualified nothing.
//
// #6127 (ADR 0005): every section reads a GET procedure the route prefetches on the server, so the
// first paint is the page, not a two-box skeleton, and each section renders its own pending,
// refused, failed and empty states. Cancel/resume go through the mutation contract. The billing-
// admin sections (cards, plan history, charges, invoices) render only for a viewer who holds the
// billing permission; anyone else gets one note saying so, instead of four sections that refuse.

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, formatMoney, scaleMoney } from "@repo/format";
import {
	cancelSubscriptionPlan,
	openBillingPortal,
	resumeSubscriptionPlan,
} from "@/app/server/actions/checkout";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import {
	GiftPlanBadges,
	GiftPlanMeta,
	GiftPlanPrice,
	GIFT_CARD,
	KeepProButton,
	useGiftPlan,
} from "@/components/gifts/billing/gift-plan";
import { GuestPassesSection } from "@/components/gifts/billing/guest-passes-section";
import { KeepProDialog } from "@/components/gifts/billing/keep-pro-dialog";
import { manageReason } from "@/components/errors/manage-gate";
import { RegionError } from "@repo/ui/region-error";
import { CreateOrgSheet } from "@/components/org/create-org-sheet";
import {
	EnterpriseAlert,
	EnterprisePlanCard,
	EnterpriseSection,
	enterpriseLayout,
	PilotBasePlanCard,
} from "@/components/enterprise/enterprise-billing";
import { useUpgradeSheet } from "@/components/org/upgrade-sheet-provider";
import { ClockText } from "@/components/settings/usage/clock-text";
import { SettingsSection } from "@/components/settings/settings-ui";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { globalHref } from "@/lib/routing";
import { taxExcludedNote } from "@/lib/billing/subscription-price";
import { consumerPriceLabel } from "@repo/legal/commerce";
import { useAwaitingBrowserAnswer } from "@/lib/query/use-awaiting-browser-answer";
import { orpc } from "@/lib/rpc/client";
import type { BillingSummary } from "@/lib/rpc/procedures/billing";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { PageToolbar } from "@repo/ui/page-toolbar";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { aiPlanMeta, localizePlan, planMeta } from "@repo/plan-catalog";
import { dateLocaleFor } from "@/i18n/locales";
import { useActiveOrgSlug, useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { BillingSkeleton } from "./billing-skeleton";
import { RegionRefusal, refusalOf, retryUnlessRefused } from "./read-state";
import { RecentInvoices } from "./recent-invoices";
import { PaymentMethodsCard } from "./payment-methods-card";
import { PlanHistoryTimeline } from "./plan-history-timeline";
import { TransactionsTable } from "./transactions-table";

/**
 * The status tier each subscription state draws (R6 F-24). Billing's words are not in the shared
 * `STATUS_TIER` vocabulary, so the tier is explicit rather than falling to the silent `idle`.
 */
const STATE_TIER: Record<BillingSummary["state"], StatusTier> = {
	none: "disabled",
	trialing: "active",
	active: "active",
	canceling: "pending",
	past_due: "failed",
	canceled: "disabled",
};

/**
 * The plan card's lifecycle button label key (R6 F-36). It is derived from `cancelAtPeriodEnd`, the
 * same field that decides what the click does, so a `past_due` subscription already set to cancel
 * reads "Resume plan" and resumes — the label and the action can no longer disagree.
 */
function lifecycleLabel(cancelAtPeriodEnd: boolean): "resumePlan" | "cancelPlan" {
	return cancelAtPeriodEnd ? "resumePlan" : "cancelPlan";
}

/** The element id of the Payment methods section, which the past-due notice links to. */
export const PAYMENT_METHODS_ANCHOR = "payment-methods";

/** The Billing page: the summary decides which page this is, then each section reads its own. */
export function BillingPanel() {
	const summary = useQuery(orpc.billing.summary.queryOptions({ retry: retryUnlessRefused }));
	const [createOpen, setCreateOpen] = useState(false);
	const orgSlug = useActiveOrgSlug();
	const t = useTranslations("billingSettings.panel");

	if (summary.data === undefined) {
		if (summary.isError) {
			const refusal = refusalOf(summary.error);
			return refusal ? (
				<RegionRefusal refusal={refusal} />
			) : (
				<RegionError
					title={t("loadFailedTitle")}
					description={t("loadFailedDescription")}
					onRetry={() => void summary.refetch()}
				/>
			);
		}
		return <BillingSkeleton />;
	}

	// Self-managed / community: no Stripe → entitlements come from the license. This is the edition
	// gate, unchanged by #6127: the summary decides it. The nav shows License, not Billing, on a
	// self-managed instance (#6939), so this card is only reached by its address: it points there.
	if (!summary.data.hosted) {
		return (
			<Card className="p-6">
				<SectionHeading
					title={t("selfManagedTitle")}
					description={t("selfManagedDescription")}
				/>
				<Link
					href={globalHref(orgSlug, "settings/license")}
					className="mt-3 inline-flex items-center gap-1 text-ui-sm font-medium text-text-primary underline underline-offset-4"
				>
					{t("viewLicense")}
				</Link>
			</Card>
		);
	}

	// Free user with no org yet: an org is the paid, shared workspace — create one.
	if (!summary.data.hasOrg) {
		return (
			<>
				<Card className="p-6">
					{/* A section heading, not a page title: these fallback cards are the whole page in
					    this state, but the billing page has never carried an `h1` and the console no
					    longer has page titles at all — the breadcrumb says "Billing". */}
					<SectionHeading
						className="max-w-prose"
						title={t("createOrgTitle")}
						description={t("createOrgDescription")}
					/>
					<Button className="mt-4" onClick={() => setCreateOpen(true)}>
						{t("createOrg")}
					</Button>
				</Card>
				<CreateOrgSheet open={createOpen} onOpenChange={setCreateOpen} />
			</>
		);
	}

	return <BillingView summary={summary.data} />;
}

/** The hosted org's billing page. */
function BillingView({ summary }: { summary: BillingSummary }) {
	const t = useTranslations("billingSettings.panel");
	const tState = useTranslations("billingSettings.state");
	const locale = useLocale();
	const dateLocale = dateLocaleFor(locale);
	const fetchWorkspace = useWorkspaceStore((s) => s.fetchWorkspace);
	// Cancelling asks first (#4276). Resuming does not: it RESTORES the subscription, and a
	// confirmation in front of an undo is friction with nothing behind it. The registry
	// (apps/console/destructive-actions.yaml, `billing.subscription.cancel`) records the dialog
	// this state opens.
	//
	// WHAT ACTUALLY EXERCISES IT is `e2e/flows/billing.spec.ts` ("Cancel plan opens a
	// confirmation…"), against the `team` persona's real Stripe trial. NOT the audit leg: that
	// entry's `fixture:` field is documentation, not a seeding directive, and no seeder in `e2e/`
	// materialises a subscription for the audit org — `audit/context.ts:seedRouteFixtures` writes
	// one project, one job and one support case and deliberately nothing else. So `hasSub` below
	// is false there, the trigger is never rendered, and `audit/destructive.spec.ts` records the
	// control as WITHHELD every gate. Read the other way round: delete the flows spec and this
	// dialog is measured by nothing at all.
	const [cancelOpen, setCancelOpen] = useState(false);
	// Hobby → Pro upgrades open the shared in-place upgrade sheet (no inline plan dialog).
	const { openUpgrade } = useUpgradeSheet();
	// Gifted plan time (#8004): the gift or pass holding the plan, a queued gift, renewal credit.
	const gift = useGiftPlan(summary.canManageBilling);
	const holding = gift?.holding ?? null;
	// Keep Pro (#8019): the dialog naming the first charge, then the upgrade sheet, whose checkout the
	// server defers to the gift's end.
	const [keepOpen, setKeepOpen] = useState(false);
	// `?keep=pro` — where the banners' and the emails' "Keep Pro" and "Restore Pro" land: once, for a
	// viewer who may change the plan, the Keep Pro dialog while a gift holds the plan, or the upgrade
	// sheet on an organization back on Hobby. Waits for the gift state, which loads after the summary.
	const searchParams = useSearchParams();
	const keepOpened = useRef(false);
	const wantsKeep = searchParams.get("keep") === "pro";
	const giftLoaded = gift !== null;
	// The dialog the URL asked for is open until it is closed once; derived, not set from an effect.
	const [keepFromUrlClosed, setKeepFromUrlClosed] = useState(false);
	const keepDialogOpen = keepOpen || (wantsKeep && !keepFromUrlClosed && summary.canManageBilling && holding !== null);
	/** Opens or closes the Keep Pro dialog; closing it also ends the `?keep=pro` request. */
	const setKeepDialogOpen = (open: boolean) => {
		setKeepOpen(open);
		if (!open) setKeepFromUrlClosed(true);
	};
	useEffect(() => {
		if (!wantsKeep || keepOpened.current || !summary.canManageBilling || !giftLoaded) return;
		if (holding === null && summary.plan === "community") {
			keepOpened.current = true;
			openUpgrade();
		}
	}, [wantsKeep, summary.canManageBilling, summary.plan, openUpgrade, giftLoaded, holding]);

	// A plan change shows on this card, on the plan history, and in the usage page's plan readout;
	// the shell's plan badge reads the workspace store, which is refreshed alongside.
	const planChanged = [
		orpc.billing.summary.key(),
		orpc.billing.planHistory.key(),
		orpc.usage.org.key(),
	];
	const resume = useActionMutation(resumeSubscriptionPlan, {
		invalidates: planChanged,
		outcome: { on: "screen" },
		onSuccess: () => void fetchWorkspace(),
	});
	const cancel = useActionMutation(cancelSubscriptionPlan, {
		invalidates: planChanged,
		outcome: { on: "screen" },
		onSuccess: () => void fetchWorkspace(),
	});
	const pending = resume.isPending || cancel.isPending;
	// Enterprise (#8255): where the org stands decides the alert above the plan, what the plan card is,
	// and the card under it (components/enterprise/enterprise-billing.tsx). Until it loads, or if it
	// fails, the page is the plain one: the Enterprise parts are additions, never in the way of billing.
	const enterprise = useQuery(orpc.billing.enterprise.queryOptions({ retry: retryUnlessRefused }));
	const enterpriseView = enterprise.data;
	const layout = enterpriseView ? enterpriseLayout(enterpriseView.standing, summary.plan) : null;
	// CON-L3 (R6 F-03): changing the plan is the billing permission's, the same `manage_billing` the
	// write asks for. A viewer without it sees the control disabled with the reason, never an
	// enabled button that the server then refuses.
	const planReason = manageReason({ canManage: summary.canManageBilling });

	// A subscription exists to manage (show a period + Cancel/Resume) for any live-ish state.
	const hasSub =
		summary.state === "active" ||
		summary.state === "trialing" ||
		summary.state === "canceling" ||
		summary.state === "past_due";
	// The plain plan card (no Enterprise or pilot card in its place) offers "Upgrade to Pro" whenever
	// nothing holds the plan and no subscription exists. The page offers the upgrade ONCE (#8278): the
	// Guest passes empty state used to repeat the same button under it, so a Hobby page carried two
	// buttons with one name, ambiguous to a screen reader and to `getByRole`. The empty state keeps its
	// own action only where the card above has none.
	const enterpriseCard =
		layout?.planCard === "enterprise" ||
		(layout?.planCard === "pilot_base" && enterpriseView?.standing.kind === "pilot");
	const planCardUpgrades = !enterpriseCard && !holding && !hasSub;

	const meta = localizePlan(planMeta(summary.plan), locale);
	// The unit price is the provider's (summary.unitAmount = what the subscription actually bills,
	// in the currency it bills in — lib/billing/subscription-price.ts), never the catalog. Per-seat plans bill unit × seats; a null unit
	// (Enterprise/custom, or community) → `monthly` is null and we show meta.priceLabel.
	const seatCount = summary.seats ?? Math.max(1, summary.memberCount);
	// NO CONVERSION AND NO CURRENCY LITERAL BELOW (#4176 part b). `unitAmount` is a `Money` in
	// minor units, which is what `formatMoney` takes, so the `* 100` this file used to apply at
	// three renders is gone along with the `/ 100` in `getBillingSummary` it existed to undo.
	// `scaleMoney` carries the currency through the seat multiplication, so the per-seat line and
	// the monthly total cannot end up rendered in different currencies.
	const unit = summary.unitAmount;
	const monthly = unit === null ? null : meta.perSeat ? scaleMoney(unit, seatCount) : unit;
	const { state } = summary;
	// The Hobby tier is the free baseline — its card shows only the plan name + tagline + an
	// Upgrade CTA (no lifecycle badge, no price figure). Only paid tiers show state + price.
	const isHobby = summary.plan === "community";
	// The plan is currently entitled (filled badge) for any live-ish state.
	const isEntitled =
		state === "active" || state === "trialing" || state === "canceling";
	// currentPeriodEnd is only populated while the sub is live, so this label is only ever
	// shown for active/trialing ("Renews") or canceling ("Cancels") — never a contradiction.
	// A date in the VIEWER's zone, so it is rendered after hydration (ClockText).
	const periodEnd = summary.currentPeriodEnd;
	const periodVerb = state === "canceling" ? "cancels" : "renews";
	// A future charge only exists while renewing — never when canceling / canceled / past_due.
	const showNextCharge =
		(state === "active" || state === "trialing") &&
		monthly !== null &&
		monthly.minor > 0 &&
		Boolean(summary.currentPeriodEnd);

	return (
		<div>
			<PageToolbar
				className="mb-6"
				description={t("description")}
				actions={
					<Button variant="ghost" size="sm" nativeButton={false} render={<Link href="/redeem" />}>
						{t("redeemCode")}
					</Button>
				}
			/>
			{enterpriseView && layout?.alert ? <EnterpriseAlert standing={enterpriseView.standing} /> : null}
			{/* current plan */}
			<SettingsSection title={t("currentPlan")}>
				{enterpriseView && layout?.planCard === "enterprise" ? (
					<EnterprisePlanCard standing={enterpriseView.standing} aiRow={<AiPlanRow />} />
				) : enterpriseView && layout?.planCard === "pilot_base" && enterpriseView.standing.kind === "pilot" ? (
					<PilotBasePlanCard plan={enterpriseView.standing.returnsTo} aiRow={<AiPlanRow />} />
				) : (
				<div className="overflow-hidden rounded-lg border border-border bg-surface shadow-sm">
					<div className="flex flex-wrap items-start justify-between gap-5 px-6 py-[22px]">
						<div className="flex flex-col gap-[9px]">
							<div className="flex items-center gap-2.5">
								<span className="font-display text-display-xs font-semibold tracking-[-0.02em] text-text-primary">
									{meta.name}
								</span>
								{holding ? (
									<GiftPlanBadges holding={holding} />
								) : !isHobby && (
									<>
										<StatusBadge
											status={state}
											tier={STATE_TIER[state]}
											label={tState(state)}
										/>
										{isEntitled && (
											<span className="font-mono text-ui-3xs uppercase tracking-[0.1em] text-text-secondary">
												{t("monthly")}
											</span>
										)}
									</>
								)}
							</div>
							{holding && gift ? (
								<GiftPlanMeta state={gift} tagline={meta.tagline} />
							) : (
							<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-tertiary">
								<span>{meta.tagline}</span>
								{periodEnd && (
									<>
										<span className="size-[3px] rounded-full bg-text-disabled" />
										<span>
											{t.rich(periodVerb, {
												date: () => (
													<ClockText
														sizer="30 Sept 2026"
														text={() => formatDate(periodEnd, "date", undefined, dateLocale)}
													/>
												),
											})}
										</span>
									</>
								)}
							</div>
							)}
						</div>
						{holding ? (
							<GiftPlanPrice holding={holding} />
						) : !isHobby && (
							<div className="flex flex-col items-end gap-[3px] text-right">
								<div className="font-display text-display-xs font-semibold tracking-[-0.03em] text-text-primary">
									{monthly === null ? (
										meta.priceLabel
									) : (
										<>
											{formatMoney(monthly, dateLocale)}
											<span className="font-mono text-ui-sm font-normal text-text-tertiary">
												{t("perMonth")}
											</span>
										</>
									)}
								</div>
								{meta.perSeat && unit !== null && monthly !== null && monthly.minor > 0 && (
									<div className="font-mono text-ui-2xs text-text-tertiary">
										{t("perSeat", { price: formatMoney(unit, dateLocale), count: seatCount })}
									</div>
								)}
								{/* Every plan figure is net: VAT or sales tax is added at checkout (the pricing ruling). */}
								{monthly !== null && monthly.minor > 0 && (
									<>
										<div className="font-mono text-ui-2xs text-text-tertiary">
											{taxExcludedNote(monthly.currency)}
										</div>
										{/* The VAT-inclusive price an EU consumer pays (explainer item 15). */}
										<div className="font-mono text-ui-2xs text-text-tertiary">
											{consumerPriceLabel(monthly)}
										</div>
									</>
								)}
								{showNextCharge && monthly !== null && summary.currentPeriodEnd && (
									<div className="font-mono text-ui-2xs text-text-tertiary">
										{t.rich("nextCharge", {
											amount: formatMoney(monthly, dateLocale),
											date: () => (
												<ClockText
													sizer="30 Sept 2026"
													text={() => formatDate(periodEnd ?? "", "date", undefined, dateLocale)}
												/>
											),
										})}
									</div>
								)}
								{gift?.creditMonths ? (
									<div className="font-mono text-ui-2xs text-text-tertiary">{GIFT_CARD.creditNote(gift.creditMonths)}</div>
								) : null}
							</div>
						)}
					</div>

					<AiPlanRow />

					<div className="flex flex-wrap items-center justify-end gap-4 border-t border-border bg-surface-sunken px-6 py-[14px]">
						<div className="flex gap-2.5">
							{holding ? (
								<KeepProButton onKeep={() => setKeepOpen(true)} />
							) : hasSub ? (
								<DisabledReason reason={planReason}>
									<Button
										variant="ghost"
										size="sm"
										disabled={pending}
										onClick={
											// The label and the branch read the SAME field (R6 F-36):
											// a `past_due` subscription already set to cancel used to
											// read "Cancel plan" while the click resumed it.
											summary.cancelAtPeriodEnd
												? () => resume.mutate({})
												: () => setCancelOpen(true)
										}
									>
										{t(lifecycleLabel(summary.cancelAtPeriodEnd))}
									</Button>
								</DisabledReason>
							) : (
								<DisabledReason reason={planReason}>
									<Button size="sm" onClick={openUpgrade}>
										{t("upgradeToPro")}
									</Button>
								</DisabledReason>
							)}
						</div>
					</div>
				</div>
				)}
			</SettingsSection>

			{state === "past_due" && (
				<PastDueNotice
					planName={meta.name}
					// A Paddle org's card lives in Paddle's customer portal, not in the in-page card list.
					portal={summary.provider === "paddle"}
					graceEndsAt={summary.pastDueGraceEndsAt}
					canUpdate={
						summary.canManageBilling && (summary.provider === "paddle" || summary.canManage)
					}
				/>
			)}

			{enterpriseView && layout ? <EnterpriseSection layout={layout} view={enterpriseView} /> : null}

			{summary.canManageBilling ? (
				<>
					{/* guest passes — the billing permission's, like everything below */}
					<GuestPassesSection pastDue={state === "past_due"} onUpgrade={holding || planCardUpgrades ? null : openUpgrade} />
					{holding ? (
						<KeepProDialog
							open={keepDialogOpen}
							onOpenChange={setKeepDialogOpen}
							until={holding.until}
							source={holding.source}
							seats={seatCount}
							onContinue={openUpgrade}
						/>
					) : null}

					{/* saved cards — once a customer exists */}
					{summary.canManage && (
						<div id={PAYMENT_METHODS_ANCHOR} className="scroll-mt-4">
							<PaymentMethodsCard />
						</div>
					)}

					{/* plan history */}
					<PlanHistoryTimeline />

					{/* transactions + invoices — once a customer exists */}
					{summary.canManage && (
						<>
							<TransactionsTable />
							<RecentInvoices />
						</>
					)}
				</>
			) : (
				// One note for the four sections this viewer may not read, rather than four refusals.
				<SettingsSection title={t("paymentsTitle")}>
					<RegionRefusal
						refusal="forbidden"
						description={t("paymentsRefused")}
					/>
				</SettingsSection>
			)}

			{/* Cancelling asks first. The copy states the two facts a person needs to decide:
			    entitlement runs to the period end, and the decision is reversible until then. */}
			<ConfirmAction
				open={cancelOpen}
				onOpenChange={setCancelOpen}
				title={t("cancelTitle")}
				description={
					summary.currentPeriodEnd
						? t("cancelUntil", {
								plan: meta.name,
								date: formatDate(summary.currentPeriodEnd, "date", undefined, dateLocale),
							})
						: t("cancelAtPeriodEnd", { plan: meta.name })
				}
				confirmLabel={t("cancelConfirm")}
				pendingLabel={t("cancelPending")}
				severity={{ level: "confirm" }}
				mutation={cancel}
				variables={{}}
			/>
		</div>
	);
}

/**
 * What a `past_due` subscription means, and what to do about it (CON-L3, R6 F-06). The card used to
 * show a "Past due" pill beside "Cancel plan" and nothing else, so the one action that fixes it —
 * a working card — was never offered. A past-due org-plan subscription is not in the paid set
 * (`lib/billing/org-plan-row.ts`), which is why the copy says the paid features are paused. A viewer
 * who can update the card gets the link to it; anyone else is told who can.
 */
function PastDueNotice({
	planName,
	canUpdate,
	portal,
	graceEndsAt,
}: {
	planName: string;
	canUpdate: boolean;
	/** Paddle's 7-day grace (O8): the paid features stay on until this ISO instant; null when none. */
	graceEndsAt: string | null;
	/** The payment method is managed in the provider's portal (Paddle), not in the card list below. */
	portal: boolean;
}) {
	const t = useTranslations("billingSettings.pastDue");
	const dateLocale = dateLocaleFor(useLocale());
	const openPortal = useActionMutation(openBillingPortal, {
		// Leaving for the provider's portal changes nothing this page has cached.
		invalidates: [],
		outcome: { on: "screen" }, // the browser leaves for the portal
		onSuccess: (data) => window.location.assign(data.url),
	});
	return (
		<Alert variant="destructive" className="mb-[18px]" data-testid="billing-past-due">
			<AlertTriangle />
			<AlertTitle>{t("title")}</AlertTitle>
			<AlertDescription>
				{graceEndsAt ? (
					<p>
						{t.rich("grace", {
							plan: planName,
							date: () => (
								<ClockText
									sizer="30 Sept 2026"
									text={() => formatDate(graceEndsAt, "date", undefined, dateLocale)}
								/>
							),
						})}
					</p>
				) : (
					<p>{t("paused", { plan: planName })}</p>
				)}
				{canUpdate && portal ? (
					<button
						type="button"
						disabled={openPortal.isPending}
						onClick={() => openPortal.mutate({})}
						className="font-medium text-text-primary underline underline-offset-4"
					>
						{t("update")}
					</button>
				) : canUpdate ? (
					<a
						href={`#${PAYMENT_METHODS_ANCHOR}`}
						className="font-medium text-text-primary underline underline-offset-4"
					>
						{t("update")}
					</a>
				) : (
					<p>{t("askAdmin")}</p>
				)}
			</AlertDescription>
		</Alert>
	);
}

/**
 * The plan card's AI row: the org's AI tier as one fact, and the link to the Usage page's AI
 * section, which owns the meters, credits and spend limits (#6133). Reads `usage.ai` — the same
 * cache entry the Usage page's AI card reads, prefetched by this route — and shows no price, so it
 * cannot disagree with the AI card's live one. A failed or refused read says so in the row; the
 * link stays, because the AI section renders that read's full error or refusal.
 */
function AiPlanRow() {
	const orgSlug = useActiveOrgSlug();
	const t = useTranslations("billingSettings.aiRow");
	const ai = useQuery(orpc.usage.ai.queryOptions({ retry: retryUnlessRefused }));
	// A streamed read is shown only past hydration, and a streamed server error is asked once more
	// from the browser before it is shown (#7756).
	const awaiting = useAwaitingBrowserAnswer(ai);

	let tier: ReactNode;
	if (ai.data !== undefined && !awaiting) {
		tier = <span className="text-text-primary">{aiPlanMeta(ai.data.tier).name}</span>;
	} else if (ai.isError && !awaiting) {
		tier = (
			<span className="text-text-secondary">
				{refusalOf(ai.error) ? t("notAvailable") : t("loadFailed")}
			</span>
		);
	} else {
		// The height of one `text-ui-sm` line, so the row does not move when the tier arrives.
		tier = <Skeleton aria-busy="true" className="h-4 w-16" />;
	}

	return (
		<div
			data-testid="billing-ai-plan-row"
			className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-6 py-3 text-ui-sm"
		>
			<span className="text-text-tertiary">{t("label")}</span>
			<div className="min-w-0 flex-1">{tier}</div>
			<Link
				href={`${globalHref(orgSlug, "usage")}#ai`}
				className="inline-flex items-center gap-1 text-text-secondary transition-colors hover:text-text-primary"
			>
				{t("usageLink")}
				<ArrowUpRight size={13} />
			</Link>
		</div>
	);
}
