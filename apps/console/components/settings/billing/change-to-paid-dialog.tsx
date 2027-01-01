"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Change to a paid plan" (org-settings design 2026-12-31, billing Δ1): the one action on a granted
// Enterprise card. Granted Enterprise has every Enterprise feature on and bills nothing, so the way
// forward is a choice between the two paid plans, not an "Upgrade to Pro" that reads as a downgrade:
//
//   · Enterprise, under a contract — opens the Talk to sales sheet (#8255), which asks the account
//     lead for the order form. Nothing changes until a contract is signed.
//   · Pro — opens the shared upgrade sheet, the same purchase every other "Pro" button opens. While
//     nothing is on sale it is disabled and says when Pro is available (Δ2), in the launch state's
//     own words (`salesClosedCopy`).
//
// This dialog takes no payment and writes nothing: each choice hands over to a surface that already
// exists and already enforces who may buy.

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { asSupportedCurrency } from "@repo/plan-catalog";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { cn } from "@repo/ui/utils";
import { salesClosedCopy } from "@/components/billing/launch-copy";
import { TalkToSalesSheet } from "@/components/enterprise/talk-to-sales-sheet";
import type { Locale } from "@/i18n/locales";
import { useLivePlanPrice } from "@/lib/billing/use-live-plan-price";

/**
 * The one sentence a Hobby or granted-Enterprise card says about Pro while nothing is on sale (Δ2):
 * the launch state's own heading — "Pro is available from 2 Jan 2027" once a date is announced in
 * `PAID_LAUNCH_ANNOUNCED_FOR`, "Pro isn't on sale yet" until then — as a sentence.
 */
export function notOnSaleSentence(locale: Locale): string {
	return `${salesClosedCopy(undefined, locale).heading}.`;
}

/** Which paid plan the person is choosing. */
type Choice = "enterprise" | "pro";

/** Props of {@link ChangeToPaidDialog}. */
export interface ChangeToPaidDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The organization's name, for the title. */
	orgName: string | null;
	/** The server's `billing.salesOpen` answer: `false` disables Pro; `null` (unknown) leaves it on. */
	salesOpen: boolean | null;
	/** The organization's sale currency, which prices the Pro choice. */
	currency: string | null;
	/** Opens the shared Pro upgrade sheet. */
	onChoosePro: () => void;
	/** The interface language, for the not-on-sale sentence. */
	locale: Locale;
}

/** The two-choice modal behind "Change to a paid plan". */
export function ChangeToPaidDialog({
	open,
	onOpenChange,
	orgName,
	salesOpen,
	currency,
	onChoosePro,
	locale,
}: ChangeToPaidDialogProps) {
	const t = useTranslations("billingSettings.changeToPaid");
	const [choice, setChoice] = useState<Choice>("enterprise");
	const [salesOpenSheet, setSalesOpenSheet] = useState(false);
	const proPrice = useLivePlanPrice("pro", asSupportedCurrency(currency ?? "") ?? "usd");
	const proClosed = salesOpen === false;
	const closedLine = proClosed ? notOnSaleSentence(locale) : null;
	// A closed Pro can never stay chosen: the choice falls back to Enterprise rather than to nothing.
	const chosen: Choice = proClosed ? "enterprise" : choice;

	/** Hands over to the chosen plan's own surface, closing this dialog first. */
	function proceed() {
		onOpenChange(false);
		if (chosen === "pro") onChoosePro();
		else setSalesOpenSheet(true);
	}

	return (
		<>
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent className="sm:max-w-[560px]">
					<DialogHeader>
						<DialogTitle>{orgName ? t("titleNamed", { org: orgName }) : t("title")}</DialogTitle>
						<DialogDescription>{t("description")}</DialogDescription>
					</DialogHeader>
					<fieldset className="flex flex-col gap-2">
						<legend className="sr-only">{t("legend")}</legend>
						<ChoiceRow
							name="change-to-paid"
							value="enterprise"
							checked={chosen === "enterprise"}
							onSelect={() => setChoice("enterprise")}
							title={t("enterpriseTitle")}
							detail={t("enterpriseDetail")}
						/>
						<ChoiceRow
							name="change-to-paid"
							value="pro"
							checked={chosen === "pro"}
							disabled={proClosed}
							onSelect={() => setChoice("pro")}
							title={t("proTitle", { price: proPrice.label })}
							detail={closedLine ?? t("proDetail")}
						/>
					</fieldset>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							{t("cancel")}
						</Button>
						<Button onClick={proceed}>{chosen === "pro" ? t("continuePro") : t("requestOrderForm")}</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			{/* Mounted only once asked for, as TalkToSalesButton does: it reads the Enterprise view. */}
			{salesOpenSheet ? <TalkToSalesSheet open={salesOpenSheet} onOpenChange={setSalesOpenSheet} /> : null}
		</>
	);
}

/** One radio choice: a title and one line under it. */
function ChoiceRow({
	name,
	value,
	checked,
	disabled = false,
	onSelect,
	title,
	detail,
}: {
	name: string;
	value: string;
	checked: boolean;
	disabled?: boolean;
	onSelect: () => void;
	title: string;
	detail: string;
}) {
	return (
		<label
			className={cn(
				"flex items-start gap-3 rounded-md border border-border px-3 py-2.5",
				checked && "border-border-strong bg-surface-sunken",
				disabled ? "cursor-not-allowed" : "cursor-pointer",
			)}
		>
			<input
				type="radio"
				name={name}
				value={value}
				checked={checked}
				disabled={disabled}
				onChange={onSelect}
				className="mt-0.5"
			/>
			<span className="flex min-w-0 flex-col">
				<span className={cn("text-ui-md font-medium", disabled ? "text-text-disabled" : "text-text-primary")}>
					{title}
				</span>
				<span className="text-ui-sm text-text-tertiary">{detail}</span>
			</span>
		</label>
	);
}
