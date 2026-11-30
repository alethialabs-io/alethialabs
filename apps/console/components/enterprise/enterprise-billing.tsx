"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The billing page's Enterprise parts (#8255, artboards a1–a6 of the 2026-11-30 sign-off), one per org
// state. `components/settings/billing/billing-panel.tsx` places them:
//
//   state          above "Current plan"     the "Current plan" card        below it
//   none, Hobby    —                        Hobby (unchanged)              the sales card (a1)
//   none, Pro      —                        Pro (unchanged)                the sales card + the Pro line (a2)
//   pilot          —                        Pro, or the plan it returns to the pilot card (a3)
//   scheduled      —                        unchanged                      the scheduled contract card
//   active         —                        the contract as the plan (a4)  the Contract section (a4)
//   grace          the grace alert (a5)     the plan in grace (a5)         —
//   ended, Hobby   the ended alert (a6)     Hobby (unchanged)              Restore Enterprise (a6)
//
// Where the decision comes from: lib/enterprise-plan/standing.ts. Which part shows is the pure
// `enterpriseLayout` below, so the switch is tested without rendering the page.

import { Info, TriangleAlert } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { planMeta } from "@repo/plan-catalog";
import type { BillingPlan } from "@/lib/db/schema/enums";
import type { EnterpriseStanding } from "@/lib/enterprise-plan/standing";
import { globalHref } from "@/lib/routing";
import type { EnterpriseView } from "@/lib/rpc/procedures/billing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { SettingsSection } from "@/components/settings/settings-ui";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import { creditAmount, dayCount, ENTERPRISE, enterpriseChips, enterpriseDay, planName } from "./enterprise-copy";
import { TalkToSalesButton } from "./talk-to-sales-sheet";

/** Which Enterprise parts the billing page shows. */
export interface EnterpriseLayout {
	/** The alert above "Current plan". */
	alert: "grace" | "ended" | null;
	/** What the "Current plan" card is: the page's own card, the contract's, or the plan beside a pilot. */
	planCard: "default" | "enterprise" | "pilot_base";
	/** The card under "Current plan". */
	section: "sales" | "sales_pro" | "pilot" | "scheduled" | "contract" | "restore" | null;
}

/**
 * The parts for an org on `plan` (its billing row's) standing at `standing`. An ended contract is only
 * news while the org is still on Hobby: a plan bought since is the org's own, and the page is the usual one.
 */
export function enterpriseLayout(standing: EnterpriseStanding, plan: BillingPlan): EnterpriseLayout {
	switch (standing.kind) {
		case "pilot":
			// A pilot on Hobby is written onto the row, so the row says Enterprise; the card shows the plan
			// the org returns to, and the pilot card says what is on now.
			return { alert: null, planCard: plan === "enterprise" ? "pilot_base" : "default", section: "pilot" };
		case "scheduled":
			return { alert: null, planCard: "default", section: "scheduled" };
		case "active":
			return { alert: null, planCard: "enterprise", section: "contract" };
		case "grace":
			return { alert: "grace", planCard: "enterprise", section: null };
		case "ended":
			if (plan === "community") return { alert: "ended", planCard: "default", section: "restore" };
			return { alert: null, planCard: "default", section: plan === "team" ? "sales_pro" : null };
		default:
			if (plan === "enterprise") return { alert: null, planCard: "default", section: null };
			return { alert: null, planCard: "default", section: plan === "team" ? "sales_pro" : "sales" };
	}
}

/** A mailto link to the account lead. */
function leadHref(email: string): string {
	return `mailto:${email}`;
}

/** The card shell every Enterprise part draws in, matching the page's plan card. */
function Card({ children, testId }: { children: ReactNode; testId: string }) {
	return (
		<div data-testid={testId} className="overflow-hidden rounded-lg border border-border bg-surface shadow-sm">
			{children}
		</div>
	);
}

/** The card's footer: a note on the left, actions on the right. */
function Foot({ note, children, flush = false }: { note?: ReactNode; children?: ReactNode; flush?: boolean }) {
	return (
		<div
			className={
				flush
					? "flex flex-wrap items-center justify-end gap-3 bg-surface-sunken px-6 py-3"
					: "flex flex-wrap items-center justify-end gap-3 border-t border-border bg-surface-sunken px-6 py-3"
			}
		>
			{note ? <span className="min-w-[220px] flex-1 text-ui-sm text-text-tertiary">{note}</span> : null}
			{children}
		</div>
	);
}

/** One labelled fact of a facts grid. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex min-w-0 flex-col gap-1.5 bg-surface px-6 py-3.5">
			<span className="font-mono text-ui-2xs uppercase tracking-[0.12em] text-text-tertiary">{label}</span>
			<div className="flex min-w-0 flex-col gap-0.5 break-words text-ui-md text-text-primary">{children}</div>
		</div>
	);
}

/** A grid of facts, three to a row from small screens up, hairlines between. */
function Facts({ children, top = true }: { children: ReactNode; top?: boolean }) {
	return <div className={top ? "grid gap-px border-t border-border bg-border sm:grid-cols-3" : "grid gap-px bg-border sm:grid-cols-3"}>{children}</div>;
}

/** The account lead's address, as a fact's second line. */
function LeadLine({ email }: { email: string }) {
	return (
		<a href={leadHref(email)} className="text-ui-sm text-text-secondary underline underline-offset-4 hover:text-text-primary">
			{email}
		</a>
	);
}

/** Day `day` of `days`, as a bar with its three labels under it. */
function Meter({ day, days, start, middle, end, label }: { day: number; days: number; start: string; middle: string; end: string; label: string }) {
	const pct = Math.round((Math.min(day, days) / Math.max(days, 1)) * 100);
	return (
		<div className="flex flex-col gap-2 border-t border-border px-6 py-3.5">
			<div
				role="progressbar"
				aria-label={label}
				aria-valuemin={0}
				aria-valuemax={days}
				aria-valuenow={day}
				className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted"
			>
				<div className="h-full rounded-full bg-text-primary" style={{ width: `${pct}%` }} />
			</div>
			<div className="flex flex-wrap justify-between gap-2 font-mono text-ui-2xs text-text-tertiary">
				<span>{start}</span>
				<span>{middle}</span>
				<span>{end}</span>
			</div>
		</div>
	);
}

/** The plan name row: name, badge, and an optional mono tag. */
function PlanName({ name, badge, tag }: { name: string; badge?: ReactNode; tag?: string }) {
	return (
		<div className="flex flex-wrap items-center gap-2.5">
			<span className="font-display text-display-xs font-semibold tracking-[-0.02em] text-text-primary">{name}</span>
			{badge}
			{tag ? <span className="font-mono text-ui-3xs uppercase tracking-[0.1em] text-text-secondary">{tag}</span> : null}
		</div>
	);
}

/** The small line of facts under a plan name, separated by dots. */
function Meta({ items }: { items: string[] }) {
	return (
		<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-tertiary">
			{items.map((item, i) => (
				<span key={item} className="flex items-center gap-2">
					{i > 0 ? <span className="size-[3px] rounded-full bg-text-disabled" aria-hidden /> : null}
					{item}
				</span>
			))}
		</div>
	);
}

/** The big figure on the right of a plan card, with its caption. */
function Figure({ value, caption }: { value: string; caption: string }) {
	return (
		<div className="flex flex-col items-end gap-[3px] text-right">
			<div className="font-display text-display-xs font-semibold tracking-[-0.03em] text-text-primary">{value}</div>
			<div className="font-mono text-ui-2xs text-text-tertiary">{caption}</div>
		</div>
	);
}

// ── Above "Current plan" ─────────────────────────────────────────────────────────────────────────

/** a5 and a6: the alert above "Current plan" while the contract is in grace, or once it ended. */
export function EnterpriseAlert({ standing }: { standing: EnterpriseStanding }) {
	if (standing.kind === "grace") {
		return (
			<Alert className="mb-[18px]" data-testid="enterprise-grace-alert">
				<TriangleAlert aria-hidden />
				<AlertTitle>{ENTERPRISE.graceAlertTitle(enterpriseDay(standing.endedAt))}</AlertTitle>
				<AlertDescription>
					<p>{ENTERPRISE.graceAlertBody(enterpriseDay(standing.hobbyAt))}</p>
					<a href={leadHref(standing.accountLead)} className="font-medium text-text-primary underline underline-offset-4">
						{ENTERPRISE.renewWithLead}
					</a>
				</AlertDescription>
			</Alert>
		);
	}
	if (standing.kind === "ended") {
		return (
			<Alert className="mb-[18px]" data-testid="enterprise-ended-alert">
				<Info aria-hidden />
				<AlertTitle>{ENTERPRISE.endedAlertTitle(enterpriseDay(standing.hobbyAt))}</AlertTitle>
				<AlertDescription>
					<p>{ENTERPRISE.endedAlertBody}</p>
				</AlertDescription>
			</Alert>
		);
	}
	return null;
}

// ── The "Current plan" card ──────────────────────────────────────────────────────────────────────

/** a4 and a5: the contract as the org's plan, active or in its grace. `aiRow` is the page's AI plan row. */
export function EnterprisePlanCard({ standing, aiRow }: { standing: EnterpriseStanding; aiRow: ReactNode }) {
	const meta = planMeta("enterprise");
	if (standing.kind === "active") {
		return (
			<Card testId="enterprise-plan-card">
				<div className="flex flex-wrap items-start justify-between gap-5 px-6 py-[22px]">
					<div className="flex flex-col gap-[9px]">
						<PlanName
							name={meta.name}
							badge={<StatusBadge status="active" tier="active" label="Active" />}
							tag={ENTERPRISE.annualContract}
						/>
						<Meta items={[meta.tagline, ENTERPRISE.contractEnds(enterpriseDay(standing.endsAt))]} />
					</div>
					<Figure value={ENTERPRISE.seats(standing.seats)} caption={ENTERPRISE.invoicedUnderContract} />
				</div>
				{aiRow}
				<Foot note={ENTERPRISE.changeTerms}>
					<Button variant="outline" size="sm" nativeButton={false} render={<a href={leadHref(standing.accountLead)} />}>
						{ENTERPRISE.contactLead}
					</Button>
				</Foot>
			</Card>
		);
	}
	if (standing.kind === "grace") {
		const left = Math.max(0, standing.days - standing.day);
		return (
			<Card testId="enterprise-plan-card">
				<div className="flex flex-wrap items-start justify-between gap-5 px-6 py-[22px]">
					<div className="flex flex-col gap-[9px]">
						<PlanName name={meta.name} badge={<StatusBadge status="grace" tier="pending" label={ENTERPRISE.graceBadge} />} />
						<Meta
							items={[
								ENTERPRISE.contractEnded(enterpriseDay(standing.endedAt)),
								ENTERPRISE.movesToHobby(enterpriseDay(standing.hobbyAt)),
							]}
						/>
					</div>
					<Figure value={dayCount(left)} caption={ENTERPRISE.leftInGrace} />
				</div>
				<Meter
					day={standing.day}
					days={standing.days}
					label={`${ENTERPRISE.graceDayOf(standing.day, standing.days)} in grace`}
					start={ENTERPRISE.graceEnded(enterpriseDay(standing.endedAt))}
					middle={ENTERPRISE.graceDayOf(standing.day, standing.days)}
					end={ENTERPRISE.graceHobby(enterpriseDay(standing.hobbyAt))}
				/>
				<Foot note={ENTERPRISE.accountLeadNote(standing.accountLead)}>
					<Button size="sm" nativeButton={false} render={<a href={leadHref(standing.accountLead)} />}>
						{ENTERPRISE.renewContract}
					</Button>
				</Foot>
			</Card>
		);
	}
	return null;
}

/** a3 for an org that was on `plan` before its pilot: the plan it returns to, under the running pilot. */
export function PilotBasePlanCard({ plan, aiRow }: { plan: BillingPlan; aiRow: ReactNode }) {
	const meta = planMeta(plan);
	return (
		<Card testId="pilot-base-plan-card">
			<div className="flex flex-col gap-[9px] px-6 py-[22px]">
				<PlanName name={meta.name} />
				<Meta items={[meta.tagline]} />
			</div>
			{aiRow}
		</Card>
	);
}

// ── Under "Current plan" ─────────────────────────────────────────────────────────────────────────

/** a1, a2 and a6: what Enterprise adds and the Talk to sales button; a6 words it as Restore Enterprise. */
function SalesCard({ email, pro, restore }: { email: string; pro: boolean; restore: boolean }) {
	return (
		<Card testId="enterprise-sales-card">
			<div className="flex flex-col gap-2.5 px-6 py-[22px]">
				<p className="font-display text-ui-xl font-semibold tracking-[-0.015em] text-text-primary">
					{restore ? ENTERPRISE.restoreTitle : ENTERPRISE.leadTitle}
				</p>
				<p className="max-w-[580px] text-ui-md text-text-secondary">{restore ? ENTERPRISE.restoreBody : ENTERPRISE.leadBody}</p>
				{restore ? null : (
					<ul className="flex flex-wrap gap-1.5" aria-label="What Enterprise adds">
						{enterpriseChips().map((chip) => (
							<li key={chip} className="rounded-sm border border-border px-2 py-0.5 text-ui-sm text-text-secondary">
								{chip}
							</li>
						))}
					</ul>
				)}
			</div>
			{pro ? (
				<div className="flex gap-2.5 border-t border-border bg-surface-muted px-6 py-3 text-ui-sm text-text-secondary">
					<Info className="mt-0.5 size-4 shrink-0 text-text-primary" aria-hidden />
					<span>{ENTERPRISE.proHandover}</span>
				</div>
			) : null}
			<Foot note={email ? ENTERPRISE.repliesTo(email) : undefined}>
				<TalkToSalesButton />
			</Foot>
		</Card>
	);
}

/** a3: the pilot that runs on top of the org's plan. */
function PilotCard({ standing }: { standing: Extract<EnterpriseStanding, { kind: "pilot" }> }) {
	const back = planName(standing.returnsTo);
	return (
		<Card testId="enterprise-pilot-card">
			<div className="flex flex-col gap-2.5 px-6 py-[22px]">
				<div className="flex flex-wrap items-center gap-2.5">
					<span className="font-display text-ui-xl font-semibold tracking-[-0.015em] text-text-primary">{ENTERPRISE.pilotTitle}</span>
					<StatusBadge status="pilot" tier={standing.phase === "grace" ? "pending" : "active"} label={ENTERPRISE.pilotBadge} />
				</div>
				<p className="max-w-[580px] text-ui-md text-text-secondary">{ENTERPRISE.pilotBody}</p>
			</div>
			<Meter
				day={standing.day}
				days={standing.days}
				label={ENTERPRISE.pilotDayOf(standing.day, standing.days)}
				start={ENTERPRISE.pilotStarted(enterpriseDay(standing.startedAt))}
				middle={ENTERPRISE.pilotDayOf(standing.day, standing.days)}
				end={ENTERPRISE.pilotEnds(enterpriseDay(standing.endsAt))}
			/>
			<Facts>
				<Fact label={ENTERPRISE.ifUnsigned}>{ENTERPRISE.ifUnsignedBody(enterpriseDay(standing.graceEndsAt), back)}</Fact>
				<Fact label={ENTERPRISE.yourPlan(back)}>{ENTERPRISE.yourPlanBody(standing.returnsTo !== "community")}</Fact>
				<Fact label={ENTERPRISE.accountLead}>
					<LeadLine email={standing.accountLead} />
				</Fact>
			</Facts>
			<Foot note={ENTERPRISE.pilotFoot}>
				<Button variant="outline" size="sm" nativeButton={false} render={<a href={leadHref(standing.accountLead)} />}>
					{ENTERPRISE.contactLead}
				</Button>
			</Foot>
		</Card>
	);
}

/** A contract signed whose start is still ahead. */
function ScheduledCard({ standing }: { standing: Extract<EnterpriseStanding, { kind: "scheduled" }> }) {
	return (
		<Card testId="enterprise-scheduled-card">
			<div className="flex flex-col gap-2.5 px-6 py-[22px]">
				<div className="flex flex-wrap items-center gap-2.5">
					<span className="font-display text-ui-xl font-semibold tracking-[-0.015em] text-text-primary">{planMeta("enterprise").name}</span>
					<StatusBadge status="scheduled" tier="pending" label={ENTERPRISE.scheduledBadge} />
				</div>
				<p className="max-w-[580px] text-ui-md text-text-secondary">
					{ENTERPRISE.scheduledBody(enterpriseDay(standing.startsAt), enterpriseDay(standing.endsAt), ENTERPRISE.seats(standing.seats))}
				</p>
			</div>
			<Foot note={ENTERPRISE.accountLeadNote(standing.accountLead)}>
				<Button variant="outline" size="sm" nativeButton={false} render={<a href={leadHref(standing.accountLead)} />}>
					{ENTERPRISE.contactLead}
				</Button>
			</Foot>
		</Card>
	);
}

/** a4: the contract's facts. The order form and admin contact show only to the billing permission. */
function ContractCard({ standing }: { standing: Extract<EnterpriseStanding, { kind: "active" }> }) {
	const orgSlug = useActiveOrgSlug();
	const credit = standing.proCredit;
	const creditNote = credit
		? credit.endedAt
			? ENTERPRISE.proEnded(enterpriseDay(credit.endedAt), creditAmount(credit.amountMinor, credit.currency))
			: ENTERPRISE.proEnding
		: null;
	return (
		<Card testId="enterprise-contract-card">
			<Facts top={false}>
				<Fact label={ENTERPRISE.term}>
					{ENTERPRISE.termValue(enterpriseDay(standing.startsAt), enterpriseDay(standing.endsAt))}
				</Fact>
				<Fact label={ENTERPRISE.seatsLabel}>{standing.seats}</Fact>
				{standing.contract?.orderFormReference ? (
					<Fact label={ENTERPRISE.orderForm}>
						<span className="font-mono text-ui-sm">{standing.contract.orderFormReference}</span>
					</Fact>
				) : null}
				<Fact label={ENTERPRISE.accountLead}>
					<LeadLine email={standing.accountLead} />
				</Fact>
				{standing.contract ? (
					<Fact label={ENTERPRISE.adminContact}>
						{standing.contract.adminContact.name ? <span>{standing.contract.adminContact.name}</span> : null}
						<span className="text-ui-sm text-text-secondary">{standing.contract.adminContact.email}</span>
					</Fact>
				) : null}
				<Fact label={ENTERPRISE.renewal}>{ENTERPRISE.renewalBody}</Fact>
			</Facts>
			{creditNote ? (
				<Foot note={creditNote}>
					<Button variant="ghost" size="sm" nativeButton={false} render={<Link href={globalHref(orgSlug, "settings/billing/invoices")} />}>
						{ENTERPRISE.viewInvoices}
					</Button>
				</Foot>
			) : null}
		</Card>
	);
}

/** The Enterprise section under "Current plan", or the Contract section (a4); nothing when none is due. */
export function EnterpriseSection({ layout, view }: { layout: EnterpriseLayout; view: EnterpriseView }) {
	const { standing } = view;
	let card: ReactNode = null;
	if (layout.section === "sales" || layout.section === "sales_pro" || layout.section === "restore") {
		card = <SalesCard email={view.requester.email} pro={layout.section === "sales_pro"} restore={layout.section === "restore"} />;
	} else if (layout.section === "pilot" && standing.kind === "pilot") {
		card = <PilotCard standing={standing} />;
	} else if (layout.section === "scheduled" && standing.kind === "scheduled") {
		card = <ScheduledCard standing={standing} />;
	} else if (layout.section === "contract" && standing.kind === "active") {
		card = <ContractCard standing={standing} />;
	}
	if (card === null) return null;
	return (
		<SettingsSection title={layout.section === "contract" ? ENTERPRISE.contractTitle : ENTERPRISE.sectionTitle}>{card}</SettingsSection>
	);
}
