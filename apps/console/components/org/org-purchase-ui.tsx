"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared shell for the Pro purchase sheets — the two-column PurchaseLayout (persistent
// "What's included" checklist + dynamic right panel), the post-purchase InviteView, and
// the small Field / Seat / RoleField primitives. Both the create-org sheet (new paid org)
// and the upgrade-org sheet (existing Hobby → Pro) render through these so the purchase
// UI has a single source of truth (per the monorepo "promote, don't duplicate" rule).

import { coerceEnum } from "@/lib/coerce";
import { ArrowRight, CreditCard, Plus, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import type React from "react";
import { useId } from "react";
import { z } from "zod";
import { PlanChecklist } from "@/components/billing/plan-checklist";
import { BUILT_IN_ROLE_LABELS } from "@/lib/authz/registry";
import { NEW_ORG_PLAN_COPY, type NewOrgPlanReport } from "@/lib/billing/new-org-plan-state";
import { localizePlan, type PlanCatalogEntry, type SupportedCurrency } from "@repo/plan-catalog";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";

export const ROLES = ["admin", "operator", "viewer"] as const;
export type Role = (typeof ROLES)[number];
export interface SentInvite {
	email: string;
	role: Role;
}

/** The plan price the purchase shell's summary shows, in the buyer's currency. */
export interface PurchasePrice {
	/** The currency the buyer will be charged in, as far as the sheet knows. */
	currency: SupportedCurrency;
	/** The list price, excluding VAT — "€18 / seat / mo". */
	label: string;
	/** The VAT-inclusive price for an EU consumer, shown under `label`; null when it does not apply. */
	consumerLabel: string | null;
}

/**
 * The two-column purchase shell: persistent checklist left, dynamic panel right. Without a `price`
 * the summary shows the catalog's own label (USD); a sheet that knows the buyer's currency passes one.
 */
export function PurchaseLayout({
	meta,
	price,
	heading,
	subheading,
	onClose,
	notice,
	children,
}: {
	meta: PlanCatalogEntry;
	price?: PurchasePrice;
	heading: string;
	subheading?: string;
	onClose: () => void;
	/** A failure of the step just taken (`Notice tone="problem"`), shown above the panel's body. */
	notice?: React.ReactNode;
	children: React.ReactNode;
}) {
	const t = useTranslations("checkout.purchase");
	// The catalog's display text (name, tagline, checklist) in the interface language.
	const plan = localizePlan(meta, useLocale());
	return (
		<div className="grid grid-cols-1 lg:min-h-full lg:grid-cols-[260px_1fr]">
			{/* Left strip runs full height (grid rows stretch): checklist up top, a plan
			    summary anchored at the bottom so the panel never looks cut off / empty. */}
			<aside className="hidden border-r border-border-strong bg-surface-sunken px-7 py-8 lg:flex lg:flex-col">

				<PlanChecklist meta={plan} currency={price?.currency} consumer={price?.consumerLabel != null} />
				<div className="mt-auto border-t border-border pt-5">
					<div className="flex items-baseline justify-between gap-2">
						<span className="font-display text-ui-lg font-semibold tracking-[-0.01em] text-text-primary">
							{plan.name}
						</span>
						<span className="font-mono text-ui-xs text-text-tertiary">
							{price?.label ?? plan.priceLabel}
						</span>
					</div>
					{price?.consumerLabel && (
						<p className="mt-1 text-right font-mono text-ui-2xs text-text-tertiary">
							{price.consumerLabel}
						</p>
					)}
					<p className="mt-1.5 text-ui-xs leading-snug text-text-tertiary">
						{plan.tagline}
					</p>
				</div>
			</aside>
			<div className="relative flex h-full min-h-0 flex-col px-7 pt-8">
				<button
					type="button"
					aria-label={t("close")}
					onClick={onClose}
					className="absolute right-5 top-5 z-10 rounded-sm p-1.5 text-text-tertiary transition-colors hover:bg-surface-muted hover:text-text-primary"
				>
					<X size={15} />
				</button>
				<div className="mx-auto w-full max-w-[420px] shrink-0">
					<div className="mb-6 flex flex-col items-center text-center">
						<span className="rounded-full border border-border-strong px-2.5 py-0.5 font-mono text-ui-2xs uppercase tracking-[0.12em] text-text-secondary">
							{plan.name}
						</span>
						<h1 className="mt-3 font-display text-display-xs font-semibold tracking-[-0.02em] text-text-primary">
							{heading}
						</h1>
						<p className="mt-1.5 text-ui-sm text-text-tertiary">
							{subheading ?? t("defaultSubheading")}
						</p>
					</div>
				</div>
				{/* Fills the remaining height so a child form can scroll its fields and pin its CTA. */}
				<div className="mx-auto flex w-full min-h-0 max-w-[420px] flex-1 flex-col pb-8">
					{notice && <div className="mb-4 shrink-0">{notice}</div>}
					{children}
				</div>
			</div>
		</div>
	);
}

/**
 * The plan state a finished PAID setup reports (#5522) — a status badge and one sentence that is true
 * for that state, from what the server read. It replaces the old blanket "Subscription active". The
 * words are `checkout.purchase.planState` (the same English as `NEW_ORG_PLAN_COPY`, whose tier this
 * still reads); the next step is `actionNeededNextStep`'s.
 */
function PaidPlanStatus({ report }: { report: NewOrgPlanReport }) {
	const t = useTranslations("checkout.purchase");
	const { tier } = NEW_ORG_PLAN_COPY[report.planState];
	const nextStep = report.paymentUrl ? t("nextStepPayment") : t("nextStepSupport");
	return (
		<div role="status" className="flex flex-col gap-1.5 rounded-sm border border-border px-3 py-2.5">
			<StatusBadge status={report.planState} tier={tier} label={t(`planState.${report.planState}.label`)} />
			<p className="text-ui-xs text-text-secondary">{t(`planState.${report.planState}.sentence`)}</p>
			{report.planState === "action_needed" &&
				(report.paymentUrl ? (
					<a
						href={report.paymentUrl}
						target="_blank"
						rel="noopener noreferrer"
						className="text-ui-xs text-text-primary underline underline-offset-2"
					>
						{nextStep}
					</a>
				) : (
					<p className="text-ui-xs text-text-secondary">{nextStep}</p>
				))}
		</div>
	);
}

/**
 * Post-purchase view — invite teammates (paid), or upsell to pay (card-less trial). A paid setup also
 * shows the plan state the server reported (`paidPlan`), so the screen never claims a plan that
 * is not live.
 */
export function InviteView({
	isTrialOrg,
	paidPlan = null,
	ownerEmail,
	inviteEmail,
	inviteError = null,
	problem,
	setInviteEmail,
	inviteRole,
	setInviteRole,
	sent,
	onAdd,
	onFinish,
	onAddPayment,
}: {
	isTrialOrg: boolean;
	/** The plan state of a paid create-a-team setup; null (the default) for a trial or an upgrade. */
	paidPlan?: NewOrgPlanReport | null;
	ownerEmail: string;
	inviteEmail: string;
	/** The invite field's own refusal (an address that is not one), said under the field. */
	inviteError?: string | null;
	/** A failure of the last invite that is not the field's (`Notice tone="problem"`). */
	problem?: React.ReactNode;
	setInviteEmail: (v: string) => void;
	inviteRole: Role;
	setInviteRole: (r: Role) => void;
	sent: SentInvite[];
	onAdd: () => void;
	onFinish: () => void;
	onAddPayment: () => void;
}) {
	const t = useTranslations("checkout.purchase");
	const inviteErrorId = useId();
	return (
		<div className="mx-auto flex w-full max-w-[460px] flex-col gap-4 px-7 py-8">
			<div className="flex flex-col gap-1">
				<h1 className="font-display text-display-xs font-semibold tracking-[-0.02em] text-text-primary">
					{t("inviteHeading")}
				</h1>
				<p className="text-ui-sm text-text-tertiary">
					{isTrialOrg ? t("inviteIntroTrial") : t("inviteIntroPaid")}
				</p>
			</div>

			{paidPlan && <PaidPlanStatus report={paidPlan} />}
			{problem}

			<Seat avatar="YO" name={ownerEmail || t("you")} meta={t("ownerMeta")}>
				<span className="rounded-full border border-border-strong px-2 py-0.5 font-mono text-ui-2xs uppercase tracking-wide text-text-secondary">
					{t("owner")}
				</span>
			</Seat>

			<div className="flex gap-2">
				<Input
					aria-label={t("inviteByEmail")}
					aria-invalid={inviteError ? true : undefined}
					aria-describedby={inviteError ? inviteErrorId : undefined}
					placeholder="name@company.com"
					autoComplete="off"
					value={inviteEmail}
					onChange={(e) => setInviteEmail(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							onAdd();
						}
					}}
				/>
				<RoleField
					value={inviteRole}
					onChange={setInviteRole}
					className="w-[120px] shrink-0"
				/>
				<Button
					type="button"
					variant="outline"
					size="sm"
					className="shrink-0"
					onClick={onAdd}
				>
					<Plus size={14} />
					{t("invite")}
				</Button>
			</div>
			{inviteError && (
				<p id={inviteErrorId} role="alert" className="-mt-2 text-ui-xs text-destructive">
					{inviteError}
				</p>
			)}
			<p className="text-ui-xs text-text-tertiary">
				{isTrialOrg ? t("seatNoteTrial") : t("seatNotePaid")}
			</p>
			{sent.map((inv, i) => (
				<Seat
					key={`${inv.email}-${i}`}
					avatar={inv.email.slice(0, 2).toUpperCase()}
					name={inv.email}
					meta={t("invitedPending")}
				>
					<span className="rounded-full border border-border px-2 py-0.5 font-mono text-ui-2xs text-text-tertiary">
						{BUILT_IN_ROLE_LABELS[inv.role]}
					</span>
				</Seat>
			))}

			{isTrialOrg && (
				<button
					type="button"
					onClick={onAddPayment}
					className="flex items-center justify-center gap-1.5 text-ui-xs text-text-tertiary transition-colors hover:text-text-primary"
				>
					<CreditCard size={13} />
					{t("addPayment")}
				</button>
			)}

			<Button className="mt-2 w-full" onClick={onFinish}>
				{sent.length === 0 ? t("goToOrganization") : t("finish")}
				<ArrowRight size={15} />
			</Button>
		</div>
	);
}

/** Validates an email for the invite field (shared by both sheets). */
export function isValidInviteEmail(email: string): boolean {
	return z.string().email().safeParse(email.trim()).success;
}

/**
 * A compact role <select> on the shadcn Select primitive.
 *
 * Each option is the role's LABEL from the registry (`BUILT_IN_ROLE_LABELS`), the one source every
 * other role picker reads since #5444. It used to be the raw key under CSS `capitalize`, which
 * paints "Admin" while the accessible name — and the trigger's text, which `@repo/ui/select`
 * resolves from these children — stayed "admin" (#5445).
 */
export function RoleField({
	value,
	onChange,
	className,
}: {
	value: Role;
	onChange: (role: Role) => void;
	className?: string;
}) {
	const t = useTranslations("checkout.purchase");
	return (
		<Select value={value} onValueChange={(v) => onChange(coerceEnum(v, ROLES, "viewer"))}>
			<SelectTrigger size="sm" aria-label={t("role")} className={className}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{ROLES.map((r) => (
					<SelectItem key={r} value={r}>
						{BUILT_IN_ROLE_LABELS[r]}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

/**
 * A labeled form field with an optional error.
 *
 * Pass `children` as a function to receive the `id` the rendered `<label htmlFor>` names, and put
 * it on the field: the label is then the field's accessible name and clicking it focuses the field.
 * A plain node (a composite control with no single field, such as a country select) gets the same
 * text with no association. `check:control-names` cannot follow that pairing into a caller in
 * another file, which is why such a caller carries a `reason:` row in control-names-allowlist.yaml.
 */
export function Field({
	label,
	required,
	error,
	children,
}: {
	label: string;
	required?: boolean;
	error?: string;
	children: React.ReactNode | ((id: string) => React.ReactNode);
}) {
	const t = useTranslations("checkout.purchase");
	const id = useId();
	const text = (
		<>
			{label}
			{required && (
				<span className="font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">
					{t("required")}
				</span>
			)}
		</>
	);
	const labelClass = "flex items-center gap-1.5 text-ui-md font-medium text-text-primary";
	return (
		<div className="space-y-1.5">
			{typeof children === "function" ? (
				<label htmlFor={id} className={labelClass}>
					{text}
				</label>
			) : (
				<div className={labelClass}>{text}</div>
			)}
			{typeof children === "function" ? children(id) : children}
			{error && (
				<p role="alert" className="text-ui-xs text-destructive">
					{error}
				</p>
			)}
		</div>
	);
}

/** A seat row (owner / invited member). */
export function Seat({
	avatar,
	name,
	meta,
	children,
}: {
	avatar: string;
	name: string;
	meta: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
			<span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border-strong bg-surface-muted font-mono text-ui-2xs text-text-secondary">
				{avatar}
			</span>
			<div className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-ui-sm text-text-primary">{name}</span>
				<span className="font-mono text-ui-2xs text-text-tertiary">{meta}</span>
			</div>
			{children}
		</div>
	);
}
