"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared Settings layout primitives — the authored claude.ai/design "settings" look,
// built from shadcn/ui + Tailwind token utilities (bg-surface, text-text-tertiary,
// border-border-strong, …). Every settings page composes these; there is no bespoke
// CSS module.
//
// This file USED TO SAY "presentational only (server-safe — no hooks)". It is now a client
// module, because `SettingsField` has to mint an id for its label and `SettingsSelect` has to
// read it back (see below) — and both need a hook. That costs nothing: every one of the fifteen
// modules that import from here already carries `"use client"`, so the directive only makes the
// boundary explicit instead of inherited, and it stops a future server component from importing
// `SettingsSection` and crashing on a hook it cannot see.

import { createContext, useContext, useId } from "react";
import { Search } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ComponentPropsWithRef, ReactNode } from "react";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";
import { SectionHeading } from "@repo/ui/section-heading";
import { cn } from "@repo/ui/utils";
import { SETTINGS_FIELD_ROW_CLASS } from "./settings-field-row";

/** Two-up responsive grid for pairing short sections; stacks on narrow screens. */
export function SettingsColumns({ children }: { children: ReactNode }) {
	return <div className="grid grid-cols-1 gap-x-6 lg:grid-cols-2">{children}</div>;
}

/**
 * A titled block: a `SectionHeading` + a hairline rule (+ optional trailing action), then content.
 *
 * The heading comes from `@repo/ui/section-heading` rather than a local `<h2>`, and this one call
 * site is why the rule is worth having: every settings page composes `SettingsSection`, so its
 * hand-written `font-display` heading, typeset at 14.5px, was one of the five sizes the console
 * rendered the same outline rung at. It briefly went through `PageHeader level={2}`, which typeset it at 18px
 * whatever the level — the jump from 14.5px to 18px is what surfaced the missing type scale.
 * `level={2}` keeps the document outline exactly as it was; the size is now the `--text-ui-lg`
 * rung, which is where the console's section headings already clustered.
 */
export function SettingsSection({
	title,
	action,
	children,
	className,
}: {
	title: string;
	action?: ReactNode;
	children: ReactNode;
	className?: string;
}) {
	return (
		<section className={cn("mb-[18px]", className)}>
			{/* `items-center`, not `items-baseline`: `SectionHeading` is a flex container with its
			    own inner rows, so a parent baseline resolves against its first line box rather than
			    the heading — the hairline rule already asked for `self-center` to work around that. */}
			<div className="mb-3 flex items-center gap-3">
				{/* `min-w-0` and NOT `shrink-0`: `SectionHeading` truncates its title and puts the
				    full text in a `title` attribute, but a flex item defaults to `min-width: auto`, so
				    without this the truncation can never fire and a long section title pushes the
				    rule and the action off the row instead. */}
				<SectionHeading level={2} title={title} className="min-w-0" />
				<span className="h-px flex-1 bg-border" />
				{action}
			</div>
			{children}
		</section>
	);
}

/**
 * The bordered surface card that holds a section's content — and the QUERY CONTAINER its rows
 * measure (`@container`).
 *
 * The rows below decide between stacked and side-by-side by THIS box's width, not the viewport's
 * (#6135, F027). The viewport is the wrong variable twice over: on a 400px phone the panel is about
 * 370px, and just above `lg` the page splits into `SettingsColumns`' two columns beside the sidebar,
 * which leaves each panel NARROWER than that phone. A viewport `sm:` step fixes the first and
 * re-breaks the second; a container step fixes both and any narrower host added later.
 */
export function SettingsPanel({
	children,
	className,
	danger,
}: {
	children: ReactNode;
	className?: string;
	/** Danger variant — a stronger border (the "danger zone" card). */
	danger?: boolean;
}) {
	return (
		<div
			className={cn(
				"@container rounded-lg border bg-surface shadow-sm",
				danger ? "border-border-strong" : "border-border",
				className,
			)}
		>
			{children}
		</div>
	);
}

/**
 * The id of the `SettingsField` label a control is currently rendered under, or `null` outside one.
 *
 * A settings row's label is a `<span>`, not a `<label>` — the control column can hold several
 * controls, and a `<label for>` binds exactly one — so the association has to be published rather
 * than inferred. Publishing the ID is what lets a control point `aria-labelledby` at the text the
 * user can already see, instead of every call site being asked to retype that text as an
 * `aria-label` and half of them forgetting (#3756: two on `…/settings/general` did).
 */
const SettingsFieldLabelContext = createContext<string | null>(null);

/**
 * The id of the enclosing `SettingsField`'s visible label, for a control that has to name itself.
 *
 * Only worth reaching for when a control cannot be named from its own contents — a
 * `<button role="combobox">` (which every `@repo/ui/select` trigger is) takes its name from the
 * author ONLY, so its visible text is not its accessible name.
 *
 * Deliberately NOT exported. A raw `<Select>` written directly on a settings page cannot use it
 * anyway: those live inside a `Controller` `render` prop, which is called as a function rather
 * than mounted as a component, so a hook there would be a hooks-order violation — and the page
 * component itself sits ABOVE the provider, where the answer is null. Those three write their own
 * `aria-label`. `SettingsInput` below is the second CONTROL component this file said to wait for.
 */
function useSettingsFieldLabelId(): string | null {
	return useContext(SettingsFieldLabelContext);
}

/**
 * A labeled form row: label/hint above the control in a narrow panel, a 200px label column beside
 * it from 32rem of PANEL width (`@lg:`, Tailwind's 32rem container step — the enclosing
 * `SettingsPanel` is the container).
 *
 * 32rem because the side-by-side row needs 200px of label + 24px of gap + roughly 240px before a
 * control stops being usable (~29rem); below that the old fixed `200px 1fr` grid squeezed inputs to
 * ~90px on a phone, clipped the org URL and pushed buttons out of the card (F027).
 *
 * Every row renders inside a `SettingsPanel` today. One rendered outside any container has no
 * container to measure, so `@lg:` never matches and it stays stacked at every width — legible,
 * never squeezed, which is the safe direction to fail in.
 *
 * The root carries `data-slot="settings-field"` and the label column `data-slot="settings-field-label"`,
 * so a test or a skeleton finds a row by what it IS rather than by its column template — a
 * selector on `grid-cols-[200px_1fr]` silently matched nothing once the template moved behind `@lg:`.
 */
export function SettingsField({
	label,
	hint,
	children,
}: {
	label: string;
	hint?: ReactNode;
	children: ReactNode;
}) {
	const labelId = useId();
	return (
		<div data-slot="settings-field" className={SETTINGS_FIELD_ROW_CLASS}>
			<div data-slot="settings-field-label" className="flex flex-col gap-1">
				<span id={labelId} className="text-ui-md font-medium text-text-primary">
					{label}
				</span>
				{hint && (
					<span className="text-ui-xs leading-[1.45] text-text-tertiary">
						{hint}
					</span>
				)}
			</div>
			<div className="flex min-w-0 flex-col gap-2">
				<SettingsFieldLabelContext.Provider value={labelId}>
					{children}
				</SettingsFieldLabelContext.Provider>
			</div>
		</div>
	);
}

/**
 * A footer band inside a panel — a left note + right-aligned actions (e.g. Save). It WRAPS rather
 * than squeezes: in a narrow panel the actions drop under the note and stay right-aligned
 * (`ml-auto`), instead of the note and the button fighting for one line (#6135).
 */
export function SettingsCardFoot({
	note,
	children,
}: {
	note?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border bg-surface-sunken px-[22px] py-[13px]">
			{note ? (
				<span className="text-ui-xs text-text-tertiary">{note}</span>
			) : (
				<span />
			)}
			<div className="ml-auto flex items-center gap-2">{children}</div>
		</div>
	);
}

/**
 * A danger-zone row inside a danger panel: title/description + a destructive action. The action
 * wraps under the text in a narrow panel rather than squeezing the description to a sliver (#6135).
 */
export function SettingsDangerRow({
	title,
	description,
	children,
}: {
	title: string;
	description: ReactNode;
	children: ReactNode;
}) {
	const titleId = useId();
	return (
		// `role="group"` + `aria-labelledby` so the row's title reaches the accessibility tree at
		// all. It was a bare `<div>`: visible, and associated with nothing — so a control announced
		// only "Delete" carried no trace of WHAT it deletes. `SettingsFieldRow` above already wires
		// its label this way; this row simply did not (#4462).
		//
		// A group rather than a heading on purpose: these are rows inside a panel, not sections of
		// the page, and promoting them would put every danger row into the document outline.
		<div
			role="group"
			aria-labelledby={titleId}
			className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 border-b border-border px-[22px] py-4 last:border-b-0"
		>
			{/* `flex-[1_1_16rem]`: the text claims 16rem before the action is pushed to its own line,
			    then grows to fill. Without a basis its max-content width decides, and a long
			    description would drop the button below it even in a desktop-width panel. */}
			<div className="min-w-0 flex-[1_1_16rem]">
				<div id={titleId} className="mb-[3px] text-ui-md font-medium text-text-primary">
					{title}
				</div>
				<div className="max-w-[52ch] text-ui-xs leading-[1.45] text-text-tertiary">
					{description}
				</div>
			</div>
			<div className="shrink-0">{children}</div>
		</div>
	);
}

/**
 * A single-line settings input, NAMED BY THE ROW IT SITS IN.
 *
 * This is the second control component the hook above was held back for, and it exists because
 * the alternative already failed twice. A raw `<input>` written straight into a `SettingsField`
 * has a visible label and no programmatic one: the row's label is a `<span id>`, not a
 * `<label for>`, so nothing associates them, and axe scores `label` (critical, WCAG A). The
 * release gate's audit leg measured exactly that on four inputs across four routes —
 * `/[org]/~/settings{,/general}` (3 nodes) and `/[org]/[project]/settings{,/general}` (1) — in
 * both themes. #3756 was the same defect at two other call sites.
 *
 * The fix is not four hand-written `aria-label` strings. That is what this file's own comment
 * predicted would rot ("every call site being asked to retype that text … and half of them
 * forgetting"), and a retyped label also drifts from the visible one, which is worse than none:
 * a screen reader then announces a name the sighted user cannot see.
 *
 * STYLING IS DELIBERATELY NOT OPINIONATED HERE. Every call site already composes
 * `cn(settingsControl, settingsControlSize, …)` itself, and one of the four — the org slug field
 * — is a bare input inside a prefix box that must NOT take the filled border, the focus ring or
 * `w-full`. Applying a default underneath would have changed how that row looks while claiming to
 * change only its accessible name. `className` is forwarded untouched.
 *
 * An explicit `aria-label` still wins, for a control whose row label is not its whole name.
 */
export function SettingsInput({
	"aria-label": ariaLabel,
	...props
}: ComponentPropsWithRef<"input">) {
	const fieldLabelId = useSettingsFieldLabelId();
	return (
		<input
			aria-label={ariaLabel}
			aria-labelledby={ariaLabel ? undefined : (fieldLabelId ?? undefined)}
			{...props}
		/>
	);
}

/**
 * The `<textarea>` twin of `SettingsInput`: named by the enclosing `SettingsField`'s visible
 * label through `aria-labelledby`, for the same reason and with the same rules — an explicit
 * `aria-label` wins, and `className` is forwarded untouched.
 */
export function SettingsTextarea({
	"aria-label": ariaLabel,
	...props
}: ComponentPropsWithRef<"textarea">) {
	const fieldLabelId = useSettingsFieldLabelId();
	return (
		<textarea
			aria-label={ariaLabel}
			aria-labelledby={ariaLabel ? undefined : (fieldLabelId ?? undefined)}
			{...props}
		/>
	);
}

/**
 * Tailwind classes for a settings form control (input / textarea / select): a squared field on the
 * console's input fill, the same fill `@repo/ui/input` uses. It used to rest on the sunken surface,
 * which in light reads as a disabled field (page look 2026-12-31); the sunken surface is kept for
 * what is NOT editable, such as the URL field's fixed prefix. An invalid field (`aria-invalid`) wears
 * the error border. Compose onto native elements or shadcn Input: `className={cn(settingsControl, "...")}`.
 */
export const settingsControl =
	"w-full rounded-sm border border-border-strong bg-input-fill text-ui-md text-text-primary outline-none transition-[border-color,box-shadow] placeholder:text-text-disabled focus:border-ring focus:ring-2 focus:ring-ring/15 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-ring-invalid";

/** Height + padding for single-line controls (inputs, selects). */
export const settingsControlSize = "h-[38px] px-3";

/**
 * A select built on the shadcn `Select` primitive (proper popover, keyboard nav). An
 * option with an empty-string `value` is treated as the placeholder (Radix forbids
 * empty item values), so existing call sites that pass a `{ value: "", label: "…" }`
 * leading option keep working.
 *
 * NAMING. base-ui stamps `role="combobox"` on the trigger unconditionally
 * (`SelectTrigger.js:115`, re-forced at `:193`), and here the role is TRUE — there is a real owned
 * listbox and an `aria-haspopup="listbox"` to go with it. What it also means is that the trigger is
 * named from the AUTHOR only: `namedFromContents` is false for `combobox`, so axe's
 * `button-has-visible-text` check yields `''` and a trigger reading `eu-west-1 · Frankfurt` scores
 * `button-name` CRITICAL with its label right there on screen.
 *
 * So the name is taken from the enclosing `SettingsField`'s label by default — the text the user
 * can see, pointed at rather than retyped. An explicit `aria-label` still wins (for the call sites
 * that are NOT inside a field row), and the two are never set together: `aria-labelledby` beats
 * `aria-label` in the accname algorithm, so passing both would silently discard the explicit one.
 */
export function SettingsSelect({
	value,
	onChange,
	options,
	className,
	placeholder,
	"aria-label": ariaLabel,
}: {
	value: string;
	onChange: (value: string) => void;
	options: { value: string; label: string }[];
	/** Width/extra classes for the trigger (e.g. `w-[130px]`). Defaults to full width. */
	className?: string;
	placeholder?: string;
	"aria-label"?: string;
}) {
	const ph = placeholder ?? options.find((o) => o.value === "")?.label;
	const items = options.filter((o) => o.value !== "");
	const fieldLabelId = useSettingsFieldLabelId();
	return (
		<Select value={value || undefined} onValueChange={onChange}>
			<SelectTrigger
				aria-label={ariaLabel}
				aria-labelledby={ariaLabel ? undefined : (fieldLabelId ?? undefined)}
				className={cn("w-full", className)}
			>
				<SelectValue placeholder={ph} />
			</SelectTrigger>
			<SelectContent>
				{items.map((o) => (
					<SelectItem key={o.value} value={o.value}>
						{o.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

/** A segmented count-tabs control (the design's `.tabs`). */
export function SettingsTabs<T extends string>({
	value,
	onChange,
	tabs,
}: {
	value: T;
	onChange: (value: T) => void;
	tabs: { value: T; label: string; count?: number }[];
}) {
	return (
		<div className="inline-flex gap-0.5 rounded-sm border border-border-strong bg-surface-sunken p-[3px]">
			{tabs.map((t) => {
				const on = t.value === value;
				return (
					<button
						key={t.value}
						type="button"
						onClick={() => onChange(t.value)}
						className={cn(
							"inline-flex items-center gap-[7px] rounded-[4px] px-3 py-1.5 text-ui-sm font-medium capitalize transition-colors",
							on
								? "bg-surface text-text-primary shadow-sm"
								: "text-text-tertiary hover:text-text-secondary",
						)}
					>
						{t.label}
						{t.count !== undefined && (
							<span className="font-mono text-ui-2xs text-text-tertiary">
								{t.count}
							</span>
						)}
					</button>
				);
			})}
		</div>
	);
}

/** A search box (icon + borderless input) matching the design's `.search`. */
export function SettingsSearch({
	value,
	onChange,
	placeholder,
	className,
}: {
	value: string;
	onChange: (value: string) => void;
	placeholder?: string;
	className?: string;
}) {
	const t = useTranslations("settings.ui");
	return (
		<div
			className={cn(
				"flex h-9 items-center gap-2 rounded-sm border border-border-strong bg-surface-sunken px-[11px] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/15",
				className,
			)}
		>
			<Search className="size-[15px] shrink-0 text-text-tertiary" />
			<input
				aria-label={placeholder ? placeholder.replace(/…$/, "") : t("search")}
				className="w-full border-0 bg-transparent text-ui-md text-text-primary outline-none placeholder:text-text-disabled"
				placeholder={placeholder}
				autoComplete="off"
				value={value}
				onChange={(e) => onChange(e.target.value)}
			/>
		</div>
	);
}

// `StatStrip` and `StatCell` used to live here — a container of flex-1 cells, each a mono key
// over a 22px display figure. They are deleted rather than migrated: §6 bans stat-card strips
// with no qualifier, and these two had NO call site in the console at all, so the whole cost of
// keeping them was that the next settings page needed one import to grow a strip.
//
// Worth knowing if you are reading this from the guard: `check:shared-surface` did not see them.
// Its primitive matcher is `function Stat(`, which `function StatCell(` and `function StatStrip(`
// both slip past, and its cell matcher is `<Stat` followed by whitespace or `>`, which `<StatCell`
// slips past for the same reason. The banned shape was two renames away from being invisible, and
// here it already was.
