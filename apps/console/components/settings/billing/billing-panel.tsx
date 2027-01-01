"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Billing page — the authored claude.ai/design panel composed from the shared
// settings primitives (shadcn + Tailwind tokens; no CSS module): a current-plan card, payment
// methods, the plan-history timeline, the newest invoices, and guest passes last. A Hobby→Pro
// upgrade opens the shared in-place UpgradeOrgSheet (via useUpgradeSheet) rather than an inline
// plan dialog; cancel/resume + saved cards + invoices are all in-app.
//
// The org-settings design of 2026-12-31 (management `design/org-settings-2026-12-31/billing/SPEC.md`)
// reshaped the card: one figure and one row per fact (Seats, the period, AI plan — Δ3), granted
// Enterprise says what it is and offers "Change to a paid plan" (Δ1), Hobby says when Pro goes on
// sale instead of a button that leads to "not on sale" (Δ2), and a member without the billing
// permission sees the plan and one sentence (Δ8). What the card shows is decided in
// `plan-card-model.ts`. Each charge is listed once (Δ7): every payment attempt is the Invoices page's
// Payments tab, not a second list on this page.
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
// admin sections (cards, plan history, invoices, guest passes) render only for a viewer who holds
// the billing permission; anyone else gets one note saying so, instead of four sections that refuse.

import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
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
import { Notice } from "@repo/ui/notice";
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
import { planQuotas } from "@/lib/billing/plan";
import { taxExcludedNote } from "@/lib/billing/subscription-price";
import { consumerPriceLabel } from "@repo/legal/commerce";
import { useAwaitingBrowserAnswer } from "@/lib/query/use-awaiting-browser-answer";
import { orpc } from "@/lib/rpc/client";
import type { BillingSummary } from "@/lib/rpc/procedures/billing";
import { Button } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { PageToolbar } from "@repo/ui/page-toolbar";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { aiPlanMeta, asSupportedCurrency, formatRunnerMinuteRate, localizePlan, planMeta } from "@repo/plan-catalog";
import { dateLocaleFor } from "@/i18n/locales";
import { useActiveOrgSlug, useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { BillingSkeleton } from "./billing-skeleton";
import { RegionRefusal, refusalOf, retryUnlessRefused } from "./read-state";
import { ChangeToPaidDialog, notOnSaleSentence } from "./change-to-paid-dialog";
import { RecentInvoices } from "./recent-invoices";
import { PaymentMethodsCard } from "./payment-methods-card";
import {
	periodRow,
	type PlanFoot,
	planCardKind,
	planFoot,
	type SalesAnswer,
} from "./plan-card-model";
import { PlanHistoryTimeline } from "./plan-history-timeline";

/**
 * The status tier each subscription state draws (R6 F-24). Billing's words are not in the shared
 * `STATUS_TIER` vocabulary, so the tier is explicit rather than falling to the silent `idle`.
 */
const STATE_TIER: Record<BillingSummary["state"], StatusTier> = {
	none: "disabled",
	trialing: "pending",
	active: "active",
	canceling: "caution",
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
	const orgSlug = useActiveOrgSlug();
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
	// "Change to a paid plan" on a granted Enterprise card (Δ1).
	const [changeOpen, setChangeOpen] = useState(false);
	// Hobby → Pro opens the shared in-place upgrade sheet (no inline plan dialog).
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

	const meta = localizePlan(planMeta(summary.plan), locale);
	const kind = planCardKind(summary, layout, holding !== null);
	// Whether Pro is on sale (Δ2): asked only where the answer changes the card — a billing admin's
	// card with no subscription and no gift. The upgrade sheet asks the same read with the same key,
	// so a sheet opened from here reads the cached answer. The route prefetches it for those cards.
	const asksSales = summary.canManageBilling && (kind === "hobby" || kind === "granted_enterprise");
	const sales = useQuery(
		orpc.billing.salesOpen.queryOptions({ enabled: asksSales, staleTime: Infinity, retry: 1 }),
	);
	// The read streams from the route (#7756), so it has usually resolved by the hydrating render while
	// the server drew it pending: it stays pending until hydrated, or the foot is React #418.
	const salesAwaiting = useAwaitingBrowserAnswer(sales);
	const salesAnswer: SalesAnswer = salesAwaiting
		? "pending"
		: sales.data
		? sales.data.open
			? "open"
			: "closed"
		: sales.isError
			? "unknown"
			: "pending";
	const foot = planFoot(summary, kind, salesAnswer);

	// The unit price is the provider's (summary.unitAmount = what the subscription actually bills,
	// in the currency it bills in — lib/billing/subscription-price.ts), never the catalog. Per-seat plans bill unit × seats; a null unit
	// (Enterprise/custom, or community) → `monthly` is null and we show meta.priceLabel.
	const seatCount = summary.seats ?? Math.max(1, summary.memberCount);
	// NO CONVERSION AND NO CURRENCY LITERAL BELOW (#4176 part b). `unitAmount` is a `Money` in
	// minor units, which is what `formatMoney` takes. `scaleMoney` carries the currency through the
	// seat multiplication, so the per-seat caption and the monthly total cannot end up rendered in
	// different currencies.
	const unit = summary.unitAmount;
	const monthly = unit === null ? null : meta.perSeat ? scaleMoney(unit, seatCount) : unit;
	const charges = monthly !== null && monthly.minor > 0;
	const period = periodRow(summary, charges);
	const orgName = enterpriseView?.orgName ?? null;

	return (
		<div>
			<PageToolbar
				className="mb-6"
				description={t("description")}
				actions={
					// Only an owner or admin may redeem a plan code (`redeemPlanCode`); anyone else would
					// be sent to a page that refuses them.
					summary.canRedeem ? (
						<Button variant="ghost" size="sm" nativeButton={false} render={<Link href="/redeem" />}>
							{t("redeemCode")}
						</Button>
					) : undefined
				}
			/>
			{/* Δ8: a member without the billing permission sees the plan and one sentence saying why
			    nothing else is here, and who can act — not four refusals, and not disabled buttons. */}
			{summary.canManageBilling ? null : (
				<div className="mb-[18px]" data-testid="billing-read-only">
					<Notice tone="info">
						<p>
							<span className="font-medium text-text-primary">{t("readOnlyTitle")}</span> {t("readOnlyBody")}
						</p>
					</Notice>
				</div>
			)}
			{enterpriseView && layout?.alert ? <EnterpriseAlert standing={enterpriseView.standing} /> : null}
			{/* Payment failed sits at the TOP of the page, above the plan (mockup 15-past-due): it is the
			    one thing on the page that needs doing, and the card below says the same in its own row. */}
			{summary.state === "past_due" && (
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

			{/* current plan */}
			<SettingsSection title={t("currentPlan")}>
				{enterpriseView && layout?.planCard === "enterprise" ? (
					<EnterprisePlanCard standing={enterpriseView.standing} aiRow={<AiPlanRow />} />
				) : enterpriseView && layout?.planCard === "pilot_base" && enterpriseView.standing.kind === "pilot" ? (
					<PilotBasePlanCard plan={enterpriseView.standing.returnsTo} aiRow={<AiPlanRow />} />
				) : (
				<div data-testid="billing-plan-card" className="overflow-hidden rounded-lg border border-border bg-surface shadow-sm">
					<div className="flex flex-wrap items-start justify-between gap-5 px-6 py-[22px]">
						<div className="flex flex-col gap-[9px]">
							<div className="flex items-center gap-2.5">
								<span className="font-display text-display-xs font-semibold tracking-display text-text-primary">
									{meta.name}
								</span>
								{holding ? (
									<GiftPlanBadges holding={holding} />
								) : kind === "granted_enterprise" ? (
									<StatusBadge status="granted" tier="idle" label={t("grantedBadge")} />
								) : kind === "paid" ? (
									<StatusBadge status={summary.state} tier={STATE_TIER[summary.state]} label={tState(summary.state)} />
								) : null}
							</div>
							{holding && gift ? (
								<GiftPlanMeta state={gift} tagline={meta.tagline} />
							) : (
								<p className="text-ui-sm text-text-tertiary">
									{kind === "granted_enterprise" ? (
										t("grantedLine")
									) : kind === "paid" ? (
										<IncludedMinutesLine plan={summary.plan} currency={monthly?.currency ?? null} />
									) : (
										meta.tagline
									)}
								</p>
							)}
						</div>
						{holding ? (
							<GiftPlanPrice holding={holding} />
						) : kind === "granted_enterprise" ? (
							<div className="text-right text-ui-md font-medium text-text-primary">
								{t("includedMinutes", { minutes: planQuotas("enterprise").includedRunnerMinutes })}
							</div>
						) : kind === "paid" ? (
							<div className="flex flex-col items-end gap-[3px] text-right">
								<div className="font-display text-display-xs font-semibold tracking-display text-text-primary">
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
								{/* Every plan figure is net: VAT or sales tax is added at checkout (the pricing
								    ruling). One caption: how the figure is made, and that it is net (Δ3). */}
								{charges && unit !== null && monthly !== null ? (
									<>
										<div className="font-mono text-ui-2xs text-text-tertiary">
											{meta.perSeat
												? t("seatsTimesUnit", {
														count: seatCount,
														price: formatMoney(unit, dateLocale),
														tax: taxExcludedNote(monthly.currency),
													})
												: taxExcludedNote(monthly.currency)}
										</div>
										{/* The VAT-inclusive price an EU consumer pays. The Terms promise it next to
										    each price (docs/legal/legal-set.json, terms.consumer-vat-inclusive-price),
										    so the design's Δ4 (drop it here) waits on a Terms decision. */}
										<div className="font-mono text-ui-2xs text-text-tertiary">
											{consumerPriceLabel(monthly)}
										</div>
									</>
								) : null}
								{gift?.creditMonths ? (
									<div className="font-mono text-ui-2xs text-text-tertiary">{GIFT_CARD.creditNote(gift.creditMonths)}</div>
								) : null}
							</div>
						) : null}
					</div>

					{/* Δ3: each fact once, one row each — who the seats are, what happens at the period end. */}
					{kind === "paid" && meta.perSeat && charges ? (
						<PlanFactRow
							label={t("seatsLabel")}
							link={{ href: globalHref(orgSlug, "settings/members"), label: t("membersLink") }}
						>
							<SeatsValue count={seatCount} billed={summary.seats} holders={summary.seatHolders} />
						</PlanFactRow>
					) : null}
					{kind === "paid" && summary.state === "past_due" && summary.failedCharge ? (
						// The charge row stays while a payment is past due (mockup 15): what failed, when, and
						// when Stripe tries again — in place of the next charge, which is not scheduled.
						<PlanFactRow label={t("nextChargeLabel")} testId="billing-failed-charge-row">
							{t(summary.failedCharge.retryOn ? "failedChargeValue" : "failedChargeNoRetry", {
								amount: formatMoney(summary.failedCharge.amount, dateLocale),
								date: formatDate(summary.failedCharge.failedOn, "date", "UTC", dateLocale),
								retry: summary.failedCharge.retryOn
									? formatDate(summary.failedCharge.retryOn, "date", "UTC", dateLocale)
									: "",
							})}
						</PlanFactRow>
					) : null}
					{kind === "paid" && period.kind !== "none" ? (
						<PlanFactRow label={t(PERIOD_LABEL[period.kind])} testId="billing-period-row">
							{t(PERIOD_VALUE[period.kind], {
								amount: monthly === null ? "" : formatMoney(monthly, dateLocale),
								// In UTC, the zone the provider keeps the period in: the same day on the
								// server and in every browser, so the row needs no hydration placeholder
								// (the placeholder's reserved width put a gap before the full stop).
								date: formatDate(period.date, "date", "UTC", dateLocale),
								org: orgName ?? t("thisOrganization"),
							})}
						</PlanFactRow>
					) : null}

					<AiPlanRow />

					<PlanFootBar
						foot={foot}
						notOnSale={notOnSaleSentence(locale)}
						pending={pending}
						onKeep={() => setKeepOpen(true)}
						startProHref={`${globalHref(orgSlug, "settings/billing")}?start=pro`}
						onChangeToPaid={() => setChangeOpen(true)}
						onLifecycle={summary.cancelAtPeriodEnd ? () => resume.mutate({}) : () => setCancelOpen(true)}
					/>
				</div>
				)}
			</SettingsSection>

			{/* The Enterprise card (sales, pilot, scheduled, contract, restore) is an action — Talk to sales,
			    the order form — so it is shown to the person who can take it, never to a read-only member. */}
			{/* Not the generic Enterprise upsell ("sales" on Hobby, "sales_pro" on Pro): the approved mockups
			    (05 Hobby, 15 past due, the Pro card) draw none — Talk to sales lives on the SSO, SCIM and audit
			    upsells. A pilot, a scheduled or running contract, or a restore still draws its section. */}
			{summary.canManageBilling && enterpriseView && layout && layout.section !== "sales" && layout.section !== "sales_pro" ? (
				<EnterpriseSection layout={layout} view={enterpriseView} />
			) : null}

			{summary.canManageBilling ? (
				<>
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
					{/* Once a customer exists — or during a trial, where the card goes before Pro would stop
					    (Δ5); adding the first card creates the customer. A Paddle org's card lives in
					    Paddle's portal. */}
					{(summary.canManage || (summary.state === "trialing" && summary.provider !== "paddle")) && (
						<div id={PAYMENT_METHODS_ANCHOR} className="scroll-mt-4">
							<PaymentMethodsCard trialEndsAt={summary.state === "trialing" ? summary.currentPeriodEnd : null} />
						</div>
					)}

					{/* plan history */}
					<PlanHistoryTimeline />

					{/* Invoices — the newest three, and the way to every invoice and every payment. Each
					    charge is listed once on this page (Δ7): every attempt, failed and refunded ones
					    included, is the Invoices page's Payments tab. */}
					{summary.canManage && <RecentInvoices />}

					{/* Guest passes last (Δ9): a gift to someone new, not the org's own billing. An org
					    that cannot give passes has no section at all (Δ10). */}
					<GuestPassesSection pastDue={summary.state === "past_due"} />
				</>
			) : null}

			{kind === "granted_enterprise" ? (
				<ChangeToPaidDialog
					open={changeOpen}
					onOpenChange={setChangeOpen}
					orgName={enterpriseView?.orgName ?? null}
					salesOpen={salesAnswer === "closed" ? false : salesAnswer === "open" ? true : null}
					currency={sales.data?.currency ?? null}
					onChoosePro={openUpgrade}
					locale={locale}
				/>
			) : null}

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
								date: formatDate(summary.currentPeriodEnd, "date", "UTC", dateLocale),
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

/** The label key of each period row (Δ3). */
const PERIOD_LABEL = {
	next_charge: "nextChargeLabel",
	renews: "renewsLabel",
	free_until: "freeUntilLabel",
	ends: "endsLabel",
} as const;

/** The value key of each period row (Δ3). */
const PERIOD_VALUE = {
	next_charge: "nextChargeValue",
	renews: "renewsValue",
	free_until: "freeUntilValue",
	ends: "endsValue",
} as const;

/** How many seat holders the Seats row names before "and N more" (the summary reads no more). */
const SEAT_NAMES_SHOWN = 3;

/**
 * The Seats row's value (Δ3): "2: Dana Okoye and Rafael Costa. Viewers are free." The count and the
 * names come from ONE set — the active members who are not viewers, the same set `countBillableSeats`
 * bills — so the number always matches the names, with at most {@link SEAT_NAMES_SHOWN} names and then
 * "and N more". The page look of 31 Dec read "3: Dana Okoye and Rafael Costa": the number was the
 * subscription's billed quantity and the names the holders. When the subscription still bills a
 * different number (a seat change Stripe has not taken yet), the row says that number separately
 * instead of letting the two disagree silently. Without names (the read had none) it says the count
 * alone, as it always did.
 */
function SeatsValue({
	count,
	billed,
	holders,
}: {
	count: number;
	billed: number | null;
	holders: BillingSummary["seatHolders"];
}) {
	const t = useTranslations("billingSettings.panel");
	const locale = useLocale();
	if (holders.names.length === 0) return <>{t("seatsValue", { count })}</>;
	const shown = holders.names.slice(0, SEAT_NAMES_SHOWN);
	const more = holders.total - shown.length;
	const items = more > 0 ? [...shown, t("seatsMore", { count: more })] : shown;
	const names = new Intl.ListFormat(dateLocaleFor(locale), { style: "long", type: "conjunction" }).format(items);
	const named = t("seatsNamed", { count: holders.total, names });
	return <>{billed !== null && billed !== holders.total ? `${named} ${t("seatsBilled", { count: billed })}` : named}</>;
}

/**
 * One labelled fact of the plan card (Δ3): the label, the value, and an optional link at the end —
 * the same row the AI plan has always been.
 */
function PlanFactRow({
	label,
	children,
	link,
	testId,
}: {
	label: string;
	children: ReactNode;
	link?: { href: string; label: string };
	testId?: string;
}) {
	return (
		<div
			data-testid={testId}
			className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-6 py-3 text-ui-sm"
		>
			<span className="w-36 shrink-0 text-text-tertiary">{label}</span>
			<div className="min-w-0 flex-1 text-text-primary">{children}</div>
			{link ? (
				<Link
					href={link.href}
					className="inline-flex items-center gap-1 text-text-secondary transition-colors hover:text-text-primary"
				>
					{link.label}
					<ArrowUpRight size={13} />
				</Link>
			) : null}
		</div>
	);
}

/**
 * "500 runner minutes a month included, then €0.011 a minute" (Δ3): the plan's included managed-runner
 * minutes, from its catalog version on sale, and the overage rate in the subscription's own currency
 * where the plan sells overage. A currency the catalog does not price leaves the rate off rather than
 * showing another currency's.
 */
function IncludedMinutesLine({ plan, currency }: { plan: BillingSummary["plan"]; currency: string | null }) {
	const t = useTranslations("billingSettings.panel");
	const locale = useLocale();
	const minutes = planQuotas(plan).includedRunnerMinutes;
	const supported = currency === null ? null : asSupportedCurrency(currency);
	const rate = plan === "pro" && supported !== null ? formatRunnerMinuteRate(supported, locale === "bg" ? "bg" : "en") : null;
	return <>{rate === null ? t("includedMinutesOnly", { minutes }) : t("includedMinutesThen", { minutes, rate })}</>;
}

/** The plan card's foot (Δ1, Δ2, Δ8): one action, one sentence, or — without the permission — nothing. */
function PlanFootBar({
	foot,
	notOnSale,
	pending,
	onKeep,
	startProHref,
	onChangeToPaid,
	onLifecycle,
}: {
	foot: PlanFoot;
	notOnSale: string;
	pending: boolean;
	onKeep: () => void;
	/** Start Pro opens the plan hand-off's modal over this page (`?start=pro`, read by the route). */
	startProHref: string;
	onChangeToPaid: () => void;
	onLifecycle: () => void;
}) {
	const t = useTranslations("billingSettings.panel");
	if (foot.kind === "none") return null;
	if (foot.kind === "not_on_sale") {
		return (
			<div className="border-t border-border bg-surface-sunken px-6 py-[14px] text-ui-sm text-text-secondary">
				{notOnSale}
			</div>
		);
	}
	let action: ReactNode;
	switch (foot.kind) {
		case "keep_pro":
			action = <KeepProButton onKeep={onKeep} />;
			break;
		case "lifecycle":
			// The label and the branch read the SAME field (R6 F-36): a `past_due` subscription already
			// set to cancel used to read "Cancel plan" while the click resumed it.
			// Resume restores the plan, so it is the outlined action. Cancel opens the cancellation
			// confirm, so it is the destructive variant (maintainer ruling 2027-01-01, #10852), which
			// supersedes the mockup's quiet ghost.
			action = (
				<Button variant={foot.resume ? "outline" : "destructive"} size="sm" disabled={pending} onClick={onLifecycle}>
					{t(lifecycleLabel(foot.resume))}
				</Button>
			);
			break;
		case "start_pro":
			action = (
				<Button size="sm" nativeButton={false} render={<Link href={startProHref} scroll={false} />}>
					{t("startPro")}
				</Button>
			);
			break;
		case "change_to_paid":
			action = (
				<Button variant="outline" size="sm" onClick={onChangeToPaid}>
					{t("changeToPaid")}
				</Button>
			);
			break;
		case "pending":
			// The sale answer is in flight: hold the button's place so nothing moves when it arrives.
			action = <Skeleton aria-busy="true" className="h-8 w-24 rounded-md" />;
			break;
	}
	return (
		<div className="flex flex-wrap items-center justify-end gap-4 border-t border-border bg-surface-sunken px-6 py-[14px]">
			{action}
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
		// A condition of the subscription: it holds until the payment goes through, so it is not dismissible.
		<div className="mb-[18px]" data-testid="billing-past-due">
			<Notice
				tone="problem"
				action={
					canUpdate && portal
						? { label: t("update"), onSelect: () => openPortal.mutate({}), pending: openPortal.isPending }
						: undefined
				}
			>
				<p className="font-medium">{t("title")}</p>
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
				{canUpdate && portal ? null : canUpdate ? (
					<a
						href={`#${PAYMENT_METHODS_ANCHOR}`}
						className="font-medium text-text-primary underline underline-offset-4"
					>
						{t("update")}
					</a>
				) : (
					<p>{t("askAdmin")}</p>
				)}
			</Notice>
		</div>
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
		<PlanFactRow
			label={t("label")}
			testId="billing-ai-plan-row"
			link={{ href: `${globalHref(orgSlug, "usage")}#ai`, label: t("usageLink") }}
		>
			{tier}
		</PlanFactRow>
	);
}
