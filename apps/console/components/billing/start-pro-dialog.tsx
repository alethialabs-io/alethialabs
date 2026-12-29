"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Start Pro" (first-run design 2026-12-29, `handoff-1-no-page.html`): the one modal the plan hand-off
// opens on an organization's Overview (`/{slug}?start=pro`) when `/start` could not go straight to
// checkout. It asks which organization, then, once per organization, who is paying, then the billing
// address when checkout needs it; then it opens Stripe Checkout (or starts the account's card-less
// trial while it still holds one).
//
// THE CHOSEN ORGANIZATION IS THE PAGE'S. Picking another one moves to that organization's Overview
// with the modal still open, so every purchase action this modal calls runs on the organization the
// address names (URL-wins, #4133) and cannot land on another one. `startProFor` checks it again.

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { formatMoney } from "@repo/format";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Notice } from "@repo/ui/notice";
import { cn } from "@repo/ui/utils";
import { declarePayer, payerConversionStatus } from "@/app/server/actions/legal";
import {
	type StartProOrg,
	type StartProOutcome,
	type StartProView,
	startProFor,
} from "@/app/server/actions/start-pro";
import { immediateStartAskFor } from "@/components/billing/immediate-start-consent";
import {
	BillingAddressForm,
	type DeclaredBillingAddress,
	type PayerDeclaration,
	PayerDeclarationForm,
	declaredPayerFacts,
	refusalActionFor,
} from "@/components/billing/payer-declaration-form";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { track } from "@/lib/analytics/track";
import type { ImmediateStartConsent } from "@/lib/billing/immediate-start";

/** Props of {@link StartProDialog}: the server's view, and the organization the page is on. */
export interface StartProDialogProps {
	view: StartProView;
	/** The organization the page is on; it is the one chosen. */
	orgSlug: string;
	/** The currency the pricing page showed (`?currency=`), carried to checkout unvalidated. */
	shownCurrency: string | null;
}

/** Where the modal is: the choice and the price, the payer facts, or the billing address. */
type Step = "choose" | "payer" | "address";

/** A refusal shown in place, with where it points when it has somewhere to go. */
interface Shown {
	message: string;
	action: { href: string; label: string } | null;
}

/** The address step's facts: the declared capacity, country and state. */
interface AddressFacts {
	capacity: PayerDeclaration["capacity"];
	country: string;
	state: string | null;
}

/** The "Start Pro" modal. Not now (or Escape) closes it and leaves the organization as it was. */
export function StartProDialog({ view, orgSlug, shownCurrency }: StartProDialogProps) {
	const router = useRouter();
	const t = useTranslations("checkout.startPro");
	const tPayer = useTranslations("checkout.payer");
	const formatLocale = useFormatLocale();
	const chosen = view.orgs.find((org) => org.slug === orgSlug) ?? null;
	const [step, setStep] = useState<Step>("choose");
	const [busy, setBusy] = useState(false);
	const [refusal, setRefusal] = useState<Shown | null>(null);
	const [failed, setFailed] = useState(false);
	const [facts, setFacts] = useState<AddressFacts | null>(chosen?.payer ?? null);
	const via = view.trialDays !== null ? "trial" : "checkout";
	const canContinue = chosen !== null && chosen.blocked === null;

	/** Closes the modal by dropping `?start=pro` from the address. */
	function close() {
		router.replace(`/${orgSlug}`);
	}

	/** Moves to another organization's Overview with the modal still open. */
	function choose(org: StartProOrg) {
		if (org.slug === orgSlug || org.blocked) return;
		const currency = shownCurrency ? `&currency=${encodeURIComponent(shownCurrency)}` : "";
		router.replace(`/${org.slug}?start=pro${currency}`);
	}

	/** Acts on what the purchase answered: go to checkout, show the next step, or say why not. */
	function follow(outcome: StartProOutcome, org: StartProOrg) {
		switch (outcome.kind) {
			case "checkout":
				track("upgrade_started", { plan: "pro", context: "start_pro" });
				window.location.assign(outcome.url);
				return;
			case "trial-started":
				track("trial_started", { plan: "pro", context: "start_pro" });
				router.push(`/${outcome.slug || org.slug}/~/settings/billing?checkout=trial`);
				return;
			case "terms":
				router.push(`/accept-terms?next=${encodeURIComponent(`/${org.slug}?start=pro`)}`);
				return;
			case "needs-payer":
				setStep("payer");
				return;
			case "needs-address":
				if (facts) {
					setStep("address");
				} else {
					setStep("payer");
				}
				return;
			case "refused":
				setRefusal({
					message: outcome.message,
					action: refusalActionFor(outcome.reason, org.slug, tPayer("requestEarlyAccess")),
				});
				return;
		}
	}

	/** Starts Pro on the chosen organization, with the address and consent when they were asked. */
	async function start(address?: DeclaredBillingAddress, immediateStart?: ImmediateStartConsent | null) {
		if (!chosen || busy) return;
		setBusy(true);
		setRefusal(null);
		setFailed(false);
		try {
			const result = await startProFor({
				orgId: chosen.id,
				via,
				...(address ? { billingAddress: address } : {}),
				...(immediateStart ? { immediateStart } : {}),
				...(shownCurrency ? { shownCurrency } : {}),
			});
			if (result.ok) follow(result.data, chosen);
			else setFailed(true);
		} catch {
			setFailed(true);
		} finally {
			setBusy(false);
		}
	}

	/**
	 * Records the payer facts on the chosen organization, asks the gate whether it may sell, and only
	 * then tries again. Declared first and unconditionally: the facts stay true whether or not Pro can
	 * be sold there today (the upgrade sheet's order, for the same reason).
	 */
	async function declare(next: PayerDeclaration) {
		if (!chosen || busy) return;
		setBusy(true);
		setRefusal(null);
		setFailed(false);
		try {
			const declared = declaredPayerFacts(next);
			await declarePayer(declared, { orgId: chosen.id });
			const verdict = await payerConversionStatus(declared);
			if (!verdict.allowed) {
				setRefusal({
					message: verdict.message,
					action: refusalActionFor(verdict.reason, chosen.slug, tPayer("requestEarlyAccess")),
				});
				return;
			}
			setFacts({ capacity: next.capacity, country: next.billingCountry, state: next.billingState ?? null });
			setStep("choose");
		} catch {
			setFailed(true);
			return;
		} finally {
			setBusy(false);
		}
		await start();
	}

	const price = chosen ? formatMoney(chosen.priceCents, chosen.currency, formatLocale) : null;

	return (
		<Dialog open onOpenChange={(open) => (open ? undefined : close())}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					{price ? (
						<DialogDescription>
							{t("price", { price, minutes: view.includedMinutes })}
							{" · "}
							{view.trialDays !== null ? t("trialNoCard", { days: view.trialDays }) : t("firstMonthFree")}
						</DialogDescription>
					) : null}
				</DialogHeader>
				<DialogBody className="flex flex-col gap-4">
					{refusal ? (
						<Notice tone="problem" raised>
							{refusal.message}
							{refusal.action ? (
								<>
									{" "}
									<a href={refusal.action.href} className="underline underline-offset-4">
										{refusal.action.label}
									</a>
								</>
							) : null}
						</Notice>
					) : null}
					{failed ? (
						<Notice tone="problem" raised>
							{via === "trial" ? t("trialFailed") : t("checkoutFailed")}
						</Notice>
					) : null}
					{step === "payer" ? (
						<PayerDeclarationForm
							busy={busy}
							refusal={null}
							submitLabel={via === "trial" ? t("startTrial", { days: view.trialDays ?? 30 }) : t("continue")}
							onEdit={() => setRefusal(null)}
							onBack={() => setStep("choose")}
							onDeclare={(next) => void declare(next)}
						/>
					) : step === "address" && facts ? (
						<BillingAddressForm
							country={facts.country}
							capacity={facts.capacity}
							state={facts.state}
							busy={busy}
							submitLabel={t("continue")}
							immediateStart={immediateStartAskFor(facts.capacity, facts.country, "periodic")}
							onBack={() => setStep("choose")}
							onSubmit={(address, consent) => void start(address, consent)}
						/>
					) : (
						<OrgChoice orgs={view.orgs} chosenSlug={orgSlug} busy={busy} onChoose={choose} />
					)}
				</DialogBody>
				{step === "choose" ? (
					<DialogFooter>
						<Button variant="ghost" onClick={close} disabled={busy}>
							{t("notNow")}
						</Button>
						<Button onClick={() => void start()} pending={busy} disabled={!canContinue}>
							{via === "trial" ? t("startTrial", { days: view.trialDays ?? 30 }) : t("continue")}
						</Button>
					</DialogFooter>
				) : null}
			</DialogContent>
		</Dialog>
	);
}

/** The organizations as a radio group; one already on a paid plan, or not owned, is disabled and says why. */
function OrgChoice({
	orgs,
	chosenSlug,
	busy,
	onChoose,
}: {
	orgs: readonly StartProOrg[];
	chosenSlug: string;
	busy: boolean;
	onChoose: (org: StartProOrg) => void;
}) {
	const t = useTranslations("checkout.startPro");
	return (
		<fieldset className="flex flex-col gap-2">
			<legend className="mb-2 text-ui-sm font-medium text-text-primary">{t("which")}</legend>
			{orgs.map((org) => {
				const disabled = busy || org.blocked !== null;
				const reason =
					org.blocked?.kind === "plan"
						? t("onPlanAlready", { plan: org.blocked.plan })
						: org.blocked?.kind === "not-owner"
							? org.blocked.owner
								? t("ownerOnlyNamed", { owner: org.blocked.owner })
								: t("ownerOnly")
							: null;
				return (
					<label
						key={org.id}
						className={cn(
							"flex items-start gap-3 rounded-md border border-border px-3 py-2.5",
							org.slug === chosenSlug && "border-border-strong bg-surface-sunken",
							disabled ? "cursor-not-allowed" : "cursor-pointer",
						)}
					>
						<input
							type="radio"
							name="start-pro-org"
							value={org.slug}
							checked={org.slug === chosenSlug}
							disabled={disabled}
							onChange={() => onChoose(org)}
							className="mt-0.5"
						/>
						<span className="flex min-w-0 flex-col">
							<span className={cn("text-ui-md", disabled ? "text-text-disabled" : "text-text-primary")}>
								{org.name}
							</span>
							{reason ? <span className="text-ui-sm text-text-tertiary">{reason}</span> : null}
						</span>
					</label>
				);
			})}
		</fieldset>
	);
}
