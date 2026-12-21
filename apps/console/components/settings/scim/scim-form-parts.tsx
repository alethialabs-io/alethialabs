"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The fields the setup sheet and the issue dialog share (EDN-E7-UI, #8652): a credential's lifetime
// with the date it lands on, its scopes under Advanced (all four by default, Q8), and the radio cards
// that choose a connection's one mode (Q9). Built on the settings controls and @repo/ui's Checkbox;
// the radio cards are native radios in a fieldset, so the keyboard and a screen reader get a real
// radio group with no new primitive.

import { formatDate } from "@repo/format";
import { Checkbox } from "@repo/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@repo/ui/collapsible";
import { cn } from "@repo/ui/utils";
import { ChevronRight } from "lucide-react";
import { createTranslator, useLocale, useTranslations } from "next-intl";
import { type ReactNode, useId } from "react";
import { z } from "zod";
import { settingsControl, settingsControlSize } from "@/components/settings/settings-ui";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import { ACCESS_MESSAGES } from "@/i18n/messages/access";
import { SCIM_AUTH_MODES, type ScimAuthMode } from "@/lib/db/schema/enterprise-identity";
import { SCIM_CREDENTIAL_DEFAULT_DAYS, SCIM_CREDENTIAL_MAX_DAYS, SCIM_SCOPES } from "@/lib/validations/scim";
import { modeText } from "./scim-copy";

/** A credential's lifetime and scopes as the forms hold them. */
export function credentialFormFields(locale: Locale = "en") {
	const t = createTranslator({ locale, messages: ACCESS_MESSAGES[locale], namespace: "access.scim.form" });
	return {
		expiresInDays: z
			.number({ message: t("enterDays") })
			.int(t("wholeDays"))
			.min(1, t("minDay"))
			.max(SCIM_CREDENTIAL_MAX_DAYS, t("maxYear")),
		scopes: z.array(z.enum(SCIM_SCOPES)).min(1, t("oneScope")),
	};
}

/** A fresh credential: a year, and all four scopes. */
export const CREDENTIAL_DEFAULTS = {
	expiresInDays: SCIM_CREDENTIAL_DEFAULT_DAYS,
	scopes: [...SCIM_SCOPES],
};

/** The date a credential issued now with this lifetime expires on, or null for a lifetime out of range. */
export function expiryDateFor(days: number, now: number = Date.now(), locale: Locale = "en"): string | null {
	if (!Number.isInteger(days) || days < 1 || days > SCIM_CREDENTIAL_MAX_DAYS) return null;
	return formatDate(new Date(now + days * 24 * 60 * 60 * 1000), "date", undefined, dateLocaleFor(locale));
}

/** A field's label, its control, its hint and its error, wired together. */
export function FormField({
	label,
	htmlFor,
	hint,
	hintId,
	error,
	errorId,
	children,
}: {
	label: string;
	htmlFor: string;
	hint?: ReactNode;
	hintId?: string;
	error?: string;
	errorId?: string;
	children: ReactNode;
}) {
	return (
		<div className="grid gap-1.5">
			<label htmlFor={htmlFor} className="text-ui-sm font-medium text-text-primary">
				{label}
			</label>
			{children}
			{hint ? (
				<p id={hintId} className="text-ui-sm text-text-tertiary">
					{hint}
				</p>
			) : null}
			{error ? (
				<p id={errorId} role="alert" className="text-ui-sm text-destructive">
					{error}
				</p>
			) : null}
		</div>
	);
}

/** The lifetime input, "days", and the date it lands on. */
export function DaysInput({
	id,
	days,
	describedBy,
	invalid,
	disabled,
	inputProps,
}: {
	id: string;
	days: number;
	describedBy?: string;
	invalid: boolean;
	disabled?: boolean;
	/** react-hook-form's `register("expiresInDays", { valueAsNumber: true })`. */
	inputProps: React.ComponentPropsWithRef<"input">;
}) {
	const t = useTranslations("access.scim.form");
	const locale = useLocale();
	const lands = expiryDateFor(days, undefined, locale);
	return (
		<div className="flex items-center gap-2">
			<input
				id={id}
				// Its visible label is the FormField's <label htmlFor>; named here too, so the control
				// carries its name wherever it is rendered.
				aria-label={t("daysLabel")}
				type="number"
				inputMode="numeric"
				min={1}
				max={SCIM_CREDENTIAL_MAX_DAYS}
				className={cn(settingsControl, settingsControlSize, "w-28")}
				aria-invalid={invalid ? true : undefined}
				aria-describedby={describedBy}
				disabled={disabled}
				{...inputProps}
			/>
			<span className="text-ui-sm text-text-secondary">{t("days")}</span>
			{lands ? <span className="text-ui-sm text-text-tertiary">{t("on", { date: lands })}</span> : null}
		</div>
	);
}

/** "Advanced: scopes" — collapsed, all four checked by default (Q8). */
export function ScopesField({
	value,
	onChange,
	error,
	disabled,
}: {
	value: readonly string[];
	onChange: (next: Array<(typeof SCIM_SCOPES)[number]>) => void;
	error?: string;
	disabled?: boolean;
}) {
	const errorId = useId();
	const t = useTranslations("access.scim.form");
	return (
		<Collapsible>
			<CollapsibleTrigger className="group flex items-center gap-1.5 text-ui-sm font-medium text-text-primary">
				<ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[panel-open]:rotate-90" />
				{t("advancedScopes")}
			</CollapsibleTrigger>
			<CollapsibleContent>
				<fieldset className="mt-2 grid gap-2" aria-describedby={error ? errorId : undefined} disabled={disabled}>
					<legend className="mb-1 text-ui-sm text-text-tertiary">{t("scopesLegend")}</legend>
					{SCIM_SCOPES.map((scope) => (
						<label key={scope} className="flex items-center gap-2 font-mono text-ui-sm text-text-primary">
							<Checkbox
								checked={value.includes(scope)}
								onCheckedChange={(next) =>
									onChange(
										next === true
											? SCIM_SCOPES.filter((s) => s === scope || value.includes(s))
											: SCIM_SCOPES.filter((s) => s !== scope && value.includes(s)),
									)
								}
							/>
							{scope}
						</label>
					))}
					{error ? (
						<p id={errorId} role="alert" className="text-ui-sm text-destructive">
							{error}
						</p>
					) : null}
				</fieldset>
			</CollapsibleContent>
		</Collapsible>
	);
}

/**
 * The mode as radio cards (Q9): one card per way the identity provider signs in, the chosen one
 * outlined. A native radio group, so arrow keys move between them and each is announced with its
 * description.
 */
export function ModeCards({
	value,
	onChange,
	disabled,
}: {
	value: ScimAuthMode;
	onChange: (mode: ScimAuthMode) => void;
	disabled?: boolean;
}) {
	const name = useId();
	const t = useTranslations("access.scim.form");
	const locale = useLocale();
	return (
		<fieldset className="grid gap-2" disabled={disabled}>
			<legend className="mb-1 text-ui-sm font-medium text-text-primary">{t("modeLegend")}</legend>
			{SCIM_AUTH_MODES.map((mode) => {
				const descriptionId = `${name}-${mode}-why`;
				const checked = value === mode;
				return (
					<label
						key={mode}
						data-slot="scim-mode-card"
						data-state={checked ? "checked" : "unchecked"}
						className={cn(
							"flex cursor-pointer items-start gap-2.5 rounded-sm border bg-surface px-3 py-3 transition-colors",
							checked ? "border-ink" : "border-border hover:border-border-strong",
						)}
					>
						<input
							type="radio"
							name={name}
							value={mode}
							checked={checked}
							onChange={() => onChange(mode)}
							aria-describedby={descriptionId}
							className="mt-0.5 accent-current"
						/>
						<span className="min-w-0">
							<span className="block text-ui-md font-medium text-text-primary">{modeText(mode, locale).label}</span>
							<span id={descriptionId} className="block text-ui-sm text-text-tertiary">
								{modeText(mode, locale).description}
							</span>
						</span>
					</label>
				);
			})}
			<p className="text-ui-sm text-text-tertiary">{t("oneWay")}</p>
		</fieldset>
	);
}
