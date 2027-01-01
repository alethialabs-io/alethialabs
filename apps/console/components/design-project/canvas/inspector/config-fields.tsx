"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { toRecord, toStr, toStrArray } from "@/lib/coerce";
import { ChevronDown } from "lucide-react";
import {
	type FocusEvent,
	useEffectEvent,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useForm } from "react-hook-form";
import type { NodeKind } from "../graph/types";
import { useSectionOpen } from "@/lib/stores/use-inspector-prefs-store";
import { validateNodeConfig } from "./node-validation";
import { sortSections } from "./section-order";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@repo/ui/collapsible";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";
import { Switch } from "@repo/ui/switch";
import { cn } from "@repo/ui/utils";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { RepositorySelector } from "@/components/repository-selector";
import { ListField } from "./list-field";
import { SubresourceField } from "./subresource-field";
import { BindingsField, type ServiceBinding } from "./bindings-field";
import { groupRegions, type CloudProviderSlug } from "@/lib/cloud-providers";
import {
	NO_CAPABILITIES,
	type CapabilityBag,
	type FieldCtx,
	type FieldDef,
	type FieldOption,
	type KindConfig,
	type Resolvable,
	type SectionDef,
} from "./config-schema";
import { provenanceNote, regionCodes, withSelected } from "./capability-options";
import { RadioCardGroup } from "@/components/forms/radio-card-group";
import { ConnectorSelect } from "./connector-select";

type Config = Record<string, unknown>;

/**
 * The card's editing buffer.
 *
 * Every control used to write to the canvas store on each keystroke, and the store answers a write
 * by re-running two whole-graph normalizers, re-deriving the edges and re-serialising the draft to
 * sessionStorage. Two of the defects that made these cards "hard to make work" were symptoms of
 * that: a list's Add wrote `""`, which the write path stripped, so the new row vanished as it
 * appeared; and clearing a required number wrote `0`, so backspacing to retype fought you.
 *
 * A half-typed value now lives HERE — a react-hook-form buffer over the node's config — and reaches
 * the store once, on blur, as one patch. Discrete controls (a switch, a select, a picker) have no
 * half-typed state, so they commit immediately.
 *
 * ── WHAT THE BUFFER MAY DEFER, AND WHAT IT MAY NOT (#4445) ───────────────────────────────────────
 *
 * It defers the WRITE. It must not defer the TRUTH. A node's readiness badge — "Needs setup" on the
 * board, the status strip on the card — is derived by `useNodeReadiness` from the STORE, so for as
 * long as a cleared required field sat only in the buffer the card went on saying the design was
 * deployable over a config the deploy would reject. The inline error under the field already read
 * the buffer (`errors`, below), so the card and the field two inches from it disagreed, and the one
 * that was wrong was the one a user acts on.
 *
 * So a TEXT write commits early — and only — on the keystroke that CHANGES whether the schema
 * accepts the field: the clear that breaks it, and the first character that fixes it. Everything in
 * between still buffers, so the per-keystroke store write this buffer exists to remove stays gone
 * (an edit session costs at most one extra patch in each direction).
 *
 * Deliberately TEXT only, and that bound is the whole design rather than a convenience. A `number`
 * field holds raw TEXT while you type — including the `""` you pass through on the way from 20 to
 * 200 — and `flushNumber` deliberately RESTORES the committed value there rather than writing the
 * empty; a `list` holds blank rows that `flush` deliberately DROPS on the way out. Both of those are
 * states the schema rejects, so a blanket commit-on-invalid would write precisely the two values
 * #4256 was built to withhold, and would undo it while appearing to fix this.
 *
 * ── LEAVING WITHOUT A BLUR (#6837) ──────────────────────────────────────────────────────────────
 *
 * The inspector has no Save button, so "commits on blur" is only true if every way out of a field
 * is a blur. Two are not: the card unmounting under a focused field (the rail closes, the view
 * changes), and the card being handed ANOTHER node's config while a field is half-typed (the rail
 * follows the subject without remounting). A field that has buffered a value and not yet committed
 * it is therefore recorded as PENDING, together with the `onChange` it was typed against, and both
 * exits flush it there through the same `flush`/`flushNumber` rules a blur uses. The second exit
 * runs in a layout effect, before react-hook-form's own effect re-seeds the buffer from the new
 * config, so what is flushed is still what was typed, and it goes to the node it was typed into.
 */
export interface FieldBuffer {
	/** Buffer a value without touching the store — keystroke-level edits. A text write that flips
	 * the field between valid and invalid commits with it, so readiness can never lag the buffer. */
	write: (field: FieldDef, value: unknown) => void;
	/** Buffer AND commit — for controls whose every change is a whole value. */
	set: (field: FieldDef, value: unknown) => void;
	/** Commit a field's buffered value (blur). Lists drop their blank rows here, not on write. */
	flush: (field: FieldDef) => void;
	/** Commit a NUMBER field's buffered text: empty means "the default" on an optional field, and
	 * on a required one means nothing at all — the last committed value is restored, never 0. */
	flushNumber: (field: FieldDef, isFloat: boolean) => void;
	/** Commit a patch that spans keys this field model cannot express (the connector picker). */
	commitPatch: (patch: Config) => void;
}

/** A number field's display text: the buffer holds raw text while typing, a number once committed. */
function numberText(raw: unknown): string {
	if (raw === null || raw === undefined) return "";
	return typeof raw === "number" ? String(raw) : toStr(raw);
}

/** Resolve a static-or-derived field attribute against the current context. */
function resolve<T>(
	r: Resolvable<T> | undefined,
	ctx: FieldCtx,
): T | undefined {
	if (typeof r !== "function") return r;
	// @ts-expect-error Resolvable<T> = T | ((ctx)=>T); T may itself be a function type, so typeof==="function" can't narrow r to the resolver
	return r(ctx);
}

/** Whether a number field parses as a float: declared so, or stepped in fractions. */
function isFloatField(field: FieldDef, ctx: FieldCtx): boolean {
	const step = resolve(field.step, ctx);
	return Boolean(field.float || (typeof step === "number" && step < 1));
}

/** The field types whose control buffers keystrokes, so a value can be typed and not yet committed. */
function buffersKeystrokes(field: FieldDef): boolean {
	return field.type === "text" || field.type === "number" || field.type === "list";
}

/**
 * A field row was focused as a whole (the review view's "Go to" focuses the element marked
 * `data-field-key`), so hand the focus to the first control inside it that can take it.
 *
 * One rule for every field type, rather than a `data-field-key` threaded into eleven controls and
 * the repository selector this file does not own: a composite (a list, radio cards, a repository
 * picker) has no single control to mark, and its first focusable one is the honest landing place.
 * A focus that landed on a child is not the row's, and is left alone.
 */
function focusFirstControl(event: FocusEvent<HTMLDivElement>) {
	const row = event.currentTarget;
	if (event.target !== row) return;
	const candidates = Array.from(
		row.querySelectorAll<HTMLElement>("input, button, select, textarea, [tabindex]"),
	);
	for (const el of candidates) {
		if (el.tabIndex < 0) continue;
		if (el.matches(":disabled, [aria-hidden='true'], input[type='hidden']")) continue;
		el.focus();
		if (row.ownerDocument.activeElement === el) return;
	}
}

/**
 * The grouped region dropdown. Takes the whole ctx rather than just `provider` so the account-aware
 * source lives in `capability-options.regionCodes` alongside every other picker, instead of this
 * file growing a second, divergent notion of "which regions exist".
 */
function RegionSelect({
	ctx,
	id,
	provider,
	value,
	onChange,
}: {
	ctx: FieldCtx;
	/** Ties the trigger to its `<Label htmlFor>` — see `OptionSelect`. */
	id?: string;
	provider: CloudProviderSlug;
	value: string;
	onChange: (v: string) => void;
}) {
	const groups = groupRegions(regionCodes(ctx), provider);
	return (
		<Select value={value || ""} onValueChange={onChange}>
			<SelectTrigger id={id} className="h-9 text-sm">
				<SelectValue placeholder="Region" />
			</SelectTrigger>
			<SelectContent>
				{groups.map((g) => (
					<SelectGroup key={g.group}>
						<SelectLabel>{g.group}</SelectLabel>
						{g.regions.map((r) => (
							<SelectItem key={r.value} value={r.value}>
								{r.label} ({r.value})
							</SelectItem>
						))}
					</SelectGroup>
				))}
			</SelectContent>
		</Select>
	);
}

/**
 * The one select that renders `FieldOption[]` — shared by the inspector's `select` fields and by
 * subresource rows, which previously carried their own copy and drifted from it.
 *
 * Advisory is INK ONLY. A `not_launchable` option stays selectable, because availability is
 * design-time guidance and the deploy is the authority (#918) — never pass `disabled`.
 */
export function OptionSelect({
	id,
	options,
	value,
	onChange,
	placeholder,
	className,
}: {
	id?: string;
	options: FieldOption[];
	value: string;
	onChange: (v: string) => void;
	placeholder?: string;
	className?: string;
}) {
	// Pin the stored value in, so a value the account can't launch (or one left over from a provider
	// change) can't vanish and leave a blank trigger silently disagreeing with the saved config.
	const opts = withSelected(options, value);
	return (
		<Select value={value || opts[0]?.value || ""} onValueChange={onChange}>
			<SelectTrigger id={id} className={className ?? "h-9 text-sm"}>
				<SelectValue placeholder={placeholder} />
			</SelectTrigger>
			<SelectContent>
				{opts.map((o) => (
					<SelectItem key={o.value} value={o.value}>
						<span className="flex items-center gap-2">
							<span
								className={cn(o.advisory?.level === "unavailable" && "text-muted-foreground")}
							>
								{o.label}
							</span>
							{o.advisory ? (
								<span
									className="vx-eyebrow shrink-0 text-ui-3xs text-muted-foreground"
									title={o.advisory.note}
								>
									{o.advisory.level === "unavailable" ? "unavailable" : "unverified"}
								</span>
							) : null}
						</span>
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

/**
 * A free-text field that SUGGESTS the account's offerings — the control for a value the cloud may
 * never list back.
 *
 * `instance_class` and a cache `engine_version` are the escape hatches: they override the portable
 * model with a provider-specific string, and a user must be able to pin one the enumeration lanes
 * have not reported (an account that hasn't synced, a SKU only orderable on an older version, a
 * region the anchor didn't cover). A `<Select>` structurally cannot hold such a value, so these keep
 * a real input — the suggestions are additive, never a gate.
 *
 * The input IS the value: typing patches the config exactly as the plain text control does, so the
 * list never has to open for the field to work. Suggestions filter on what has been typed.
 *
 * Deliberately NOT a base-ui Popover, for the reason `@repo/ui/multi-combobox` documents: an
 * input-is-the-trigger typeahead fights that trigger/dismiss model (opening on focus vs its
 * outside-press dismiss). This mirrors that component instead — controlled `open`, closed on blur,
 * rows `preventDefault` their mousedown so a click doesn't blur the input out from under itself.
 *
 * Advisory is INK ONLY here as well (#918): a `not_launchable` suggestion stays pickable.
 */
export function OptionCombobox({
	id,
	options,
	value,
	onChange,
	placeholder,
	mono,
}: {
	id?: string;
	options: FieldOption[];
	value: string;
	onChange: (v: string) => void;
	placeholder?: string;
	mono?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const q = value.trim().toLowerCase();
	// Filter on the typed text, but never hide everything just because the value matches one option
	// exactly — after picking a suggestion the list would otherwise collapse to that single row.
	const filtered = q
		? options.filter((o) => `${o.value} ${o.label}`.toLowerCase().includes(q))
		: options;

	return (
		<div className="relative">
			{/* The `role="combobox"` STAYS, against #3756's third bullet, and the two claims that
			    bullet rests on were both measured false against the pinned versions:

			    1. "The role is untrue: no text input." There IS one — this control is an `<input>` the
			       user types into, and `<input role="combobox">` is the ARIA 1.2 combobox pattern
			       itself. The other two sites the issue names are `<button>`s inside a base-ui
			       Popover, where the role is untrue and comes off; this one is the opposite shape,
			       which is why it is the one the issue asked to check before changing.
			    2. "axe covers it under `aria-input-field-name`." It does not. That rule's `matches` is
			       `noNamingMethodMatches`, which excludes any element whose host language already
			       gives it a naming method — and `<input>` has one. Driven against axe-core 4.13.0 in
			       jsdom, `<input role="combobox">` with no name at all comes back INAPPLICABLE to all
			       three name rules, not violating. The rule fires on `<div role="combobox">`, where
			       there is no native label to fall back on.

			    What names this input is the same thing that names it without the role: it is a
			    labelable element, `FieldRow` renders a real `<Label htmlFor>`, and the accessible name
			    is the field's label. Removing a true role to satisfy a rule that never applied would
			    have traded a working typeahead announcement for nothing. The sweep asserts the NAME,
			    so the claim survives either way. */}
			<Input
				id={id}
				value={value}
				placeholder={placeholder}
				autoComplete="off"
				role="combobox"
				aria-expanded={open}
				className={cn("h-9 text-sm", mono && "font-mono")}
				onChange={(e) => {
					onChange(e.target.value);
					setOpen(true);
				}}
				onFocus={() => setOpen(true)}
				onBlur={() => setOpen(false)}
			/>
			{/* The list below is a typeahead popover, so it takes the overlay rung by NAME. `z-50`
			    sat in the gap the scale leaves empty (its in-flow lifts stop at 30, its chrome
			    starts at 100), so it painted under the site header and under the sheet this
			    inspector opens inside — the one place a combobox must never be. */}
			{open && options.length > 0 ? (
				<div className="absolute top-full left-0 z-[var(--z-overlay)] mt-1 w-full rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md">
					<div className="max-h-56 overflow-y-auto">
						{filtered.length === 0 ? (
							// Not an error: an unlisted value is a legitimate pin, so the input keeps it.
							<div className="px-2 py-3 text-center text-xs text-muted-foreground">
								No matches — your value is kept as typed.
							</div>
						) : (
							filtered.map((o) => (
								<button
									key={o.value}
									type="button"
									// Keep focus in the input so the click lands before the blur closes us.
									onMouseDown={(e) => e.preventDefault()}
									onClick={() => {
										onChange(o.value);
										setOpen(false);
									}}
									className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent"
								>
									<span
										className={cn(
											"min-w-0 flex-1 truncate",
											o.advisory?.level === "unavailable" && "text-muted-foreground",
										)}
									>
										{o.label}
									</span>
									{o.advisory ? (
										<span
											className="vx-eyebrow shrink-0 text-ui-3xs text-muted-foreground"
											title={o.advisory.note}
										>
											{o.advisory.level === "unavailable" ? "unavailable" : "unverified"}
										</span>
									) : null}
								</button>
							))
						)}
					</div>
				</div>
			) : null}
		</div>
	);
}

/** Render one field's control. */
function FieldControl({
	field,
	ctx,
	buffer,
	id,
}: {
	field: FieldDef;
	ctx: FieldCtx;
	buffer: FieldBuffer;
	/** Ties the control to its <Label>. Without it the label is decorative and screen readers —
	 * and every accessible query — can't find the input. */
	id?: string;
}) {
	const { provider, config } = ctx;
	const raw = field.get ? field.get(config) : config[field.key];
	/** A whole value from a discrete control: buffered and committed in one go. */
	const patch = (value: unknown) => buffer.set(field, value);

	if (field.requiresProvider && !provider) {
		return (
			<p className="text-xs text-muted-foreground">
				Select a cloud account to configure this.
			</p>
		);
	}

	// Same slot-replacement as above, for a field this cell cannot honor. Prose instead of a disabled
	// control, so one gate covers all eleven field types rather than each inventing its own `disabled`
	// plumbing. (Switches render in FieldRow and handle it themselves — a toggle you can SEE is off is
	// a better answer than a sentence where the toggle used to be.)
	const unavailable = field.unavailableWhen?.(config, ctx) ?? null;
	if (unavailable) {
		return <p className="text-xs text-muted-foreground">{unavailable}</p>;
	}

	switch (field.type) {
		case "text":
			return (
				<Input
					id={id}
					value={toStr(raw)}
					placeholder={resolve(field.placeholder, ctx)}
					className={cn("h-9 text-sm", field.mono && "font-mono")}
					onChange={(e) =>
						buffer.write(
							field,
							field.transform ? field.transform(e.target.value) : e.target.value,
						)
					}
					onBlur={() => buffer.flush(field)}
				/>
			);

		case "number": {
			const step = resolve(field.step, ctx);
			const isFloat = isFloatField(field, ctx);
			return (
				<Input
					id={id}
					type="number"
					min={resolve(field.min, ctx)}
					max={resolve(field.max, ctx)}
					step={step}
					placeholder={resolve(field.placeholder, ctx)}
					value={numberText(raw)}
					className="h-9 text-sm"
					// The field holds TEXT while you type — including the empty string you pass
					// through on the way from 20 to 200. Nothing is parsed or written until blur.
					onChange={(e) => buffer.write(field, e.target.value)}
					onBlur={() => buffer.flushNumber(field, isFloat)}
				/>
			);
		}

		case "select":
			return (
				<OptionSelect
					id={id}
					options={resolve(field.options, ctx) ?? []}
					value={toStr(raw)}
					onChange={patch}
					placeholder={resolve(field.placeholder, ctx)}
				/>
			);

		// A value the cloud may never list back (a SKU, an engine version) has to stay TYPEABLE — a
		// select can only hold what is in its list. The suggestions are the account's real offerings.
		case "combobox":
			return (
				<OptionCombobox
					id={id}
					options={resolve(field.options, ctx) ?? []}
					value={toStr(raw)}
					onChange={patch}
					placeholder={resolve(field.placeholder, ctx)}
					mono={field.mono}
				/>
			);

		case "radio-card": {
			const options = resolve(field.options, ctx) ?? [];
			return (
				<RadioCardGroup
					ariaLabel={field.label}
					value={toStr(raw) || options[0]?.value || ""}
					onChange={patch}
					options={options}
					// Two-up only where the CONTAINER is wide enough for it (see RadioCardGroup); in
					// the 392px rail a card with a description needs the whole width.
					columns={options.length >= 2 ? 2 : 1}
				/>
			);
		}

		case "switch":
			// Switches render as a full labelled row (handled in FieldRow); this is unreachable.
			return null;

		case "region":
			return provider ? (
				<RegionSelect
					ctx={ctx}
					id={id}
					provider={provider}
					value={toStr(raw)}
					onChange={patch}
				/>
			) : null;

		case "repository":
			return (
				<RepositorySelector
					label=""
					placeholder="Select repository"
					value={toStr(raw) || undefined}
					onChange={(v) => patch(v || "")}
				/>
			);

		case "list":
			return (
				<ListField
					ariaLabel={field.label}
					value={toStrArray(raw)}
					placeholder={field.item?.placeholder}
					mono={field.item?.mono ?? field.mono}
					// Blank rows are dropped when the value is COMMITTED, not when it is buffered.
					// Filtering on write made "Add" useless: it appends an empty row, which the same
					// write then stripped, so the row you asked for never appeared.
					onChange={(next) => buffer.write(field, next)}
					onBlur={() => buffer.flush(field)}
				/>
			);

		case "subresource":
			return field.sub ? (
				<SubresourceField
					spec={field.sub}
					ctx={ctx}
					value={Array.isArray(raw) ? raw : []}
					onChange={patch}
				/>
			) : null;

		case "bindings":
			return (
				<BindingsField
					value={Array.isArray(raw) ? raw : []}
					onChange={patch}
					// The service inspector surfaces BYO-IaC resources as bind targets + the facet→output
					// picker; the chart-workload lane (its own panel) leaves it off (#823).
					enableIacTargets
				/>
			);

		case "connector":
			// Writes two keys at once, so it bypasses the single-key `patch` helper above — the
			// provider's knobs are only meaningful alongside the slug that declares them.
			return field.category ? (
				<ConnectorSelect
					id={id}
					category={field.category}
					value={toStr(raw) || null}
					providerConfig={toRecord(config.provider_config)}
					hiddenKnobs={field.hiddenKnobs}
					onChange={buffer.commitPatch}
				/>
			) : null;
	}
}

/** A field wrapped with its label (or, for switches, a label+switch row). */
function FieldRow({
	field,
	ctx,
	buffer,
	error,
}: {
	field: FieldDef;
	ctx: FieldCtx;
	buffer: FieldBuffer;
	/** W4 — the inline zod validation message for this field, if it's currently invalid. */
	error?: string;
}) {
	const fieldId = useId();
	const raw = field.get ? field.get(ctx.config) : ctx.config[field.key];
	const unit = resolve(field.unit, ctx);
	const label = unit ? `${field.label} (${unit})` : field.label;
	// Resolved here (not inside FieldControl) so the count reflects exactly what the control renders.
	// A field this cell cannot honor renders prose and no options, so it has no list to attribute.
	const provenance = field.unavailableWhen?.(ctx.config, ctx)
		? null
		: provenanceNote(ctx, field.capabilityAxis, (resolve(field.options, ctx) ?? []).length);

	if (field.type === "switch") {
		// A switch renders here rather than in FieldControl, so it owns both gates itself.
		// `requiresProvider` first: with no cloud picked there is nothing to be unavailable ON, and
		// letting `unavailableWhen` answer that too would give one question two owners.
		const needsProvider = Boolean(field.requiresProvider) && !ctx.provider;
		const unavailable = needsProvider
			? null
			: (field.unavailableWhen?.(ctx.config, ctx) ?? null);
		const note = needsProvider
			? "Select a cloud account to configure this."
			: unavailable;
		const off = Boolean(needsProvider || unavailable);
		const described = [
			note ?? field.description ? `${fieldId}-note` : null,
			error ? `${fieldId}-error` : null,
		]
			.filter(Boolean)
			.join(" ");
		return (
			<div
				data-field-key={field.key}
				tabIndex={-1}
				onFocus={focusFirstControl}
				className={cn(
					"rounded-none border px-3 py-2.5 outline-none",
					// Hairline weight is the de-emphasis, the same move `advanced` makes with a sunken
					// surface. No colour: an unavailable cell is a fact, not a warning.
					off ? "border-border/40" : "border-border/60",
				)}
			>
				<div className="flex items-center justify-between gap-4">
					<div className="min-w-0">
						<p
							className={cn(
								"flex items-center gap-2 text-sm font-medium",
								off && "text-muted-foreground",
							)}
						>
							{field.label}
							{/* Same typography as the option advisory above, a DIFFERENT mechanism: that one
							    is ink-only and must never disable (#918), this one marks a real gate. */}
							{unavailable && (
								<span className="vx-eyebrow shrink-0 text-ui-3xs text-muted-foreground">
									unavailable
								</span>
							)}
						</p>
						{(note ?? field.description) && (
							<p id={`${fieldId}-note`} className="mt-0.5 text-xs text-muted-foreground">
								{note ?? field.description}
							</p>
						)}
					</div>
					{/* A switch's label is a sibling <p>, not a <Label htmlFor>, so without these the
					    control has NO accessible name — a screen reader reads "switch, off" and the reason
					    for a disabled one is never announced at all. */}
					<Switch
						aria-label={field.label}
						aria-describedby={described || undefined}
						checked={off ? false : raw !== false}
						disabled={off}
						onCheckedChange={(v) => buffer.set(field, v)}
					/>
				</div>
				{/* Under the text, not beside the switch: it used to be a third flex item squeezed
				    between the label and the toggle. */}
				{error && (
					<p id={`${fieldId}-error`} className="mt-1.5 text-xs font-medium text-foreground">
						{error}
					</p>
				)}
			</div>
		);
	}

	// Composite controls (list / subresource / bindings / radio-card / repository) label their own
	// inner rows, so the section label stays decorative for those; everything else gets a real
	// label→control binding.
	//
	// `repository` joined that list in #3756. `RepositorySelector` is a SHELL of three controls — a
	// provider select, the repository trigger, and a refresh/relink button — and `htmlFor` binds
	// exactly one element, so the id it was being handed matched nothing at all and the `<Label>`
	// was decorative in fact while claiming otherwise. Each of those controls now names itself.
	const composite =
		field.type === "list" ||
		field.type === "subresource" ||
		field.type === "bindings" ||
		field.type === "radio-card" ||
		field.type === "repository";
	// The one id both halves of the binding read: the `<Label htmlFor>` here, and the `id` FieldControl
	// puts on the input it renders.
	const id = composite ? undefined : fieldId;
	const labelId = `${fieldId}-label`;

	// One column, every field full width: the rail is 392px, and the two-up grid this replaced put
	// two ~160px controls side by side, which truncated every select and split a label from its
	// pair. There is no per-field width any more: every row is the full width.
	//
	// The row is the element `data-field-key` marks, so the review view's "Go to" can land on ANY
	// field by its key; `focusFirstControl` forwards that focus to the control. A composite's row is
	// also a named group, so the label it shows is the name a screen reader hears on entering it.
	return (
		<div
			data-field-key={field.key}
			tabIndex={-1}
			onFocus={focusFirstControl}
			role={composite ? "group" : undefined}
			aria-labelledby={composite ? labelId : undefined}
			className="space-y-1.5 outline-none"
		>
			<Label id={labelId} htmlFor={id} className="text-xs">
				{label}
			</Label>
			<FieldControl field={field} ctx={ctx} buffer={buffer} id={id} />
			{error ? (
				// The inline zod error replaces the description while the field is invalid (W4). Grayscale
				// per the design system — emphasis reads through weight, not hue.
				<p className="text-xs font-medium text-foreground">{error}</p>
			) : (
				field.description &&
				field.type !== "radio-card" && (
					<p className="text-xs text-muted-foreground">{field.description}</p>
				)
			)}
			{/* Provenance, once per field rather than per option: is this list THIS account's, or the
			    whole catalog? The fail-open is invisible in the options by design, so without this the
			    two read identically. Informational only — it gates nothing. */}
			{provenance && (
				<p className="vx-eyebrow text-ui-2xs text-muted-foreground">{provenance}</p>
			)}
		</div>
	);
}

/** Compact one-line summary of a section's current values (for the collapsed header). */
function sectionSummary(section: SectionDef, ctx: FieldCtx): string {
	const chips: string[] = [];
	for (const field of section.fields) {
		if (chips.length >= 2) break;
		if (field.type === "switch") continue;
		// A list of twelve CIDRs is not a one-line summary; count them instead.
		if (
			field.type === "list" ||
			field.type === "subresource" ||
			field.type === "bindings"
		) {
			const items = field.get ? field.get(ctx.config) : ctx.config[field.key];
			if (Array.isArray(items) && items.length > 0) chips.push(`${items.length}`);
			continue;
		}
		if (field.visibleWhen && !field.visibleWhen(ctx.config, ctx)) continue;
		const raw = field.get ? field.get(ctx.config) : ctx.config[field.key];
		if (raw == null || raw === "") continue;
		if (field.type === "select" || field.type === "radio-card") {
			const opts = resolve(field.options, ctx) ?? [];
			chips.push(
				opts.find((o: FieldOption) => o.value === raw)?.label ?? String(raw),
			);
		} else if (field.type === "number") {
			const unit = resolve(field.unit, ctx);
			chips.push(unit ? `${raw} ${unit}` : String(raw));
		} else {
			chips.push(String(raw));
		}
	}
	return chips.join(" · ");
}

/** A single collapsible settings section. */
function Section({
	section,
	ctx,
	buffer,
	errors,
	kind,
}: {
	section: SectionDef;
	ctx: FieldCtx;
	buffer: FieldBuffer;
	errors: Record<string, string>;
	/** Which kind's card this is — the key the open/closed preference is remembered under. */
	kind?: NodeKind;
}) {
	const advanced = section.tier === "advanced";
	const fields = section.fields.filter(
		(f) => !f.visibleWhen || f.visibleWhen(ctx.config, ctx),
	);
	// A collapsed section hiding an invalid field would hide the error, so open it when one of its
	// fields is failing (W4).
	const hasError = fields.some((f) => errors[f.key]);
	// What is open on FIRST VIEW (#6837): only a group holding a field with no usable default. The
	// schema validator is what decides "usable" — the same one behind the inline errors and the
	// board's "Needs setup" — so the group a node needs you in is the one in front, and every group
	// whose defaults already deploy starts collapsed behind its one-line value summary. A service
	// used to open six of its eight groups at once, which is a wall, not a form.
	//
	// Taken ONCE, at mount: a default computed every render would fold the group shut under your
	// cursor the moment the last required field in it became valid.
	//
	// Without a `kind` there is no validator to ask, so the schema's own `defaultOpen` stands —
	// those surfaces (and the add palette's quick-config) keep the disclosure they were written for.
	//
	// The user's own choice still wins and is remembered per kind (`useSectionOpen`).
	const [firstView] = useState(() => (kind ? hasError : (section.defaultOpen ?? false)));
	const [open, setOpen] = useSectionOpen(kind, section.id, firstView);
	// A group you are working in stays open while you work in it. Without this, a group forced open
	// by an error folded shut under the caret on the keystroke that fixed the error.
	const [engaged, setEngaged] = useState(false);
	const shown = open || hasError || engaged;
	const summary = sectionSummary(section, ctx);

	// A section scoped to clouds this project isn't on doesn't exist for it.
	if (
		section.providerScope &&
		(!ctx.provider || !section.providerScope.includes(ctx.provider))
	) {
		return null;
	}

	// A section whose every field is hidden (e.g. provider-gated sizing) renders nothing.
	if (fields.length === 0) return null;

	return (
		<Collapsible
			open={shown}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setEngaged(false);
			}}
			className={cn(
				"rounded-none border border-border",
				advanced && "bg-surface-sunken/40",
				hasError && "border-foreground/40",
			)}
		>
			<CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
				<span className="flex min-w-0 flex-1 items-center gap-2">
					<span className="min-w-0">
						<span className="block text-sm font-medium">{section.title}</span>
						{!shown && summary && (
							<span className="block truncate text-xs text-muted-foreground">
								{summary}
							</span>
						)}
					</span>
					{/* Badge the cloud whose knobs these are, so it's obvious the field is not portable. */}
					{advanced && ctx.provider && (
						<span className="ml-1 inline-flex shrink-0 items-center gap-1 border border-border-strong px-1.5 py-0.5 font-mono text-ui-3xs uppercase tracking-wide text-muted-foreground">
							<ProviderIcon provider={ctx.provider} size={10} />
							only
						</span>
					)}
				</span>
				<ChevronDown
					aria-hidden
					className={cn(
						"h-4 w-4 shrink-0 text-muted-foreground transition-transform",
						shown && "rotate-180",
					)}
				/>
			</CollapsibleTrigger>
			{/* One column (see FieldRow). */}
			<CollapsibleContent
				className="flex flex-col gap-4 border-t border-border/60 px-3 py-3"
				onFocus={() => {
					if (!engaged) setEngaged(true);
				}}
			>
				{fields.map((field) => (
					<FieldRow
						key={field.key}
						field={field}
						ctx={ctx}
						buffer={buffer}
						error={errors[field.key]}
					/>
				))}
			</CollapsibleContent>
		</Collapsible>
	);
}

/** Renders a node kind's whole Settings body from its config schema. */
export function ConfigFields({
	schema,
	config,
	provider,
	onChange,
	kind,
	capabilities,
}: {
	schema: KindConfig;
	config: Config;
	provider: CloudProviderSlug | null;
	onChange: (patch: Config) => void;
	/** When set, each field is validated inline against this kind's zod item schema (W4). Omit for
	 * surfaces that don't want inline errors. */
	kind?: NodeKind;
	/** Account-scoped options for this node's effective identity. OPTIONAL and defaulted, so every
	 * existing mount point and test keeps working and simply resolves the static catalog. */
	capabilities?: CapabilityBag;
}) {
	// The editing buffer. `values: config` re-syncs it whenever the node's config changes for a
	// reason that is not this card — an accepted AI proposal, a store normalizer, an undo — so the
	// card can never go stale. Typing does not touch the store, so the prop does not move under
	// you; the one case it does is an external change landing mid-edit, where showing what the
	// design now SAYS is the honest answer.
	//
	// Deliberately no `resetField`/`reset` bookkeeping: those act on REGISTERED fields, and these
	// controls are driven by `setValue` + `watch` rather than `register`, so a `resetField` here
	// silently did nothing — which is how a cleared required number stayed blank instead of
	// restoring what was stored.
	const form = useForm<Config>({ values: config });
	const values = form.watch();
	// Committed truth, for the one case the buffer cannot answer: restoring a required number field
	// the user emptied. A ref, because the restore happens inside a blur handler.
	const committed = useRef(config);
	committed.current = config;
	// The kind, for the early-commit rule below. A ref because the buffer is memoized on `form` and
	// `onChange` — the rule must not rebuild every control each time a parent re-renders.
	const kindRef = useRef(kind);
	kindRef.current = kind;

	// The fields holding a typed value that has not reached the store yet, and the `onChange` they
	// were typed against. See FieldBuffer's doc, "LEAVING WITHOUT A BLUR".
	const pending = useRef(new Map<string, FieldDef>());
	const pendingTarget = useRef<((patch: Config) => void) | null>(null);
	// The field context, for the one flush that runs outside a render: a number field's float rule
	// can depend on it (a resolvable `step`).
	const ctxRef = useRef<FieldCtx | null>(null);

	const engine = useMemo(() => {
		/** Buffer a field's value; returns the config keys it wrote (a `set` field spans several). */
		const write = (field: FieldDef, value: unknown): string[] => {
			const patch = field.set
				? field.set(value, form.getValues())
				: { [field.key]: value };
			for (const [k, v] of Object.entries(patch)) {
				form.setValue(k, v, { shouldDirty: true });
			}
			return Object.keys(patch);
		};
		/** Push buffered keys to the store as ONE patch. The store's answer comes back through
		 * `values`, so the buffer does not need to be told what it just said. `emit` is the node's
		 * `onChange`, or, for a pending flush, the one the value was typed against. */
		const commit = (keys: string[], emit: (patch: Config) => void = onChange) => {
			const current = form.getValues();
			const patch: Config = {};
			for (const k of keys) patch[k] = current[k];
			emit(patch);
		};
		/** The buffered value of a field, through its own accessor. A field with `get`/`set` does
		 * NOT live under its key — the cluster's "vCPU per node" reads and writes `node_size` — so
		 * reading `values[field.key]` there answers undefined for every one of them. */
		const read = (field: FieldDef, from: Config) =>
			field.get ? field.get(from) : from[field.key];
		/** The config keys a field owns, without inventing a value to ask with. */
		const keysOf = (field: FieldDef) =>
			field.set ? Object.keys(field.set(read(field, form.getValues()), form.getValues())) : [field.key];
		/** Put back what is stored — for a field the user emptied but did not answer. */
		const restore = (field: FieldDef) => {
			write(field, read(field, committed.current));
		};
		/** Record that a field holds a typed value the store has not heard. The first pending field
		 * pins the `onChange` the flush will use. */
		const markPending = (field: FieldDef) => {
			if (pending.current.size === 0) pendingTarget.current = onChange;
			pending.current.set(field.key, field);
		};
		/** The field's value has reached the store (or been put back); nothing is pending for it. */
		const settle = (field: FieldDef) => {
			pending.current.delete(field.key);
			if (pending.current.size === 0) pendingTarget.current = null;
		};
		/**
		 * Which of `keys` the schema currently rejects in `cfg`, as a comparable string.
		 *
		 * The SAME `validateNodeConfig` the inline errors use, so "the field is showing an error" and
		 * "the store must hear about it" cannot answer differently — the disagreement in #4445 was
		 * exactly two notions of validity, one reading the buffer and one reading the store.
		 * Answers "" when there is no kind: a surface that opted out of inline validation has no
		 * schema to ask, so nothing is ever early-committed there.
		 */
		const rejected = (cfg: Config, keys: string[]): string => {
			const k = kindRef.current;
			if (!k) return "";
			const errs = validateNodeConfig(k, cfg);
			return keys.map((key) => (errs[key] ? "1" : "0")).join("");
		};
		/** Commit a buffered text or list field (a blur). Lists drop their blank rows here. */
		const flushInto = (field: FieldDef, emit: (patch: Config) => void) => {
			// An empty row is not a value — an empty CIDR fails zod at deploy with a message about
			// a field the user never typed in. Dropped HERE, on the way to the store, so the row
			// survives being added.
			if (field.type === "list") {
				const rows = read(field, form.getValues());
				if (Array.isArray(rows)) {
					commit(write(field, rows.filter((v) => typeof v !== "string" || v.trim() !== "")), emit);
					return;
				}
			}
			commit(keysOf(field), emit);
		};
		/** Commit a buffered number field's text (a blur). */
		const flushNumberInto = (
			field: FieldDef,
			isFloat: boolean,
			emit: (patch: Config) => void,
		) => {
			const text = numberText(read(field, form.getValues()));
			if (text.trim() === "") {
				// Optional (nullable column) → "use the template's default". Required → nothing was
				// said, so nothing is written: the last committed value comes back. It used to write
				// 0, which both trips the `min(1)` bound and fights you the moment you backspace.
				if (field.optional) commit(write(field, null), emit);
				else restore(field);
				return;
			}
			const n = isFloat ? Number.parseFloat(text) : Number.parseInt(text, 10);
			if (Number.isNaN(n)) {
				restore(field);
				return;
			}
			commit(write(field, n), emit);
		};

		const buffer: FieldBuffer = {
			write: (field, value) => {
				const keys = write(field, value);
				if (buffersKeystrokes(field)) markPending(field);
				// See FieldBuffer's doc: TEXT only, and only on a change of validity. `committed.current`
				// is what readiness is reading right now; `form.getValues()` is what the user has just
				// said. When those two disagree about whether this field is acceptable, the store is
				// holding a claim the card would render as truth.
				if (field.type !== "text") return;
				if (rejected(committed.current, keys) !== rejected(form.getValues(), keys)) {
					commit(keys);
					settle(field);
				}
			},
			set: (field, value) => {
				commit(write(field, value));
				settle(field);
			},
			flush: (field) => {
				flushInto(field, onChange);
				settle(field);
			},
			flushNumber: (field, isFloat) => {
				flushNumberInto(field, isFloat, onChange);
				settle(field);
			},
			commitPatch: (patch) => {
				for (const [k, v] of Object.entries(patch)) form.setValue(k, v);
				onChange(patch);
			},
		};

		/** Flush every pending field to the node it was typed into, by the rules a blur uses. */
		const flushPending = () => {
			const emit = pendingTarget.current;
			const fields = Array.from(pending.current.values());
			pending.current.clear();
			pendingTarget.current = null;
			if (!emit) return;
			const ctx = ctxRef.current;
			for (const field of fields) {
				if (field.type === "number") {
					flushNumberInto(field, ctx ? isFloatField(field, ctx) : Boolean(field.float), emit);
				} else {
					flushInto(field, emit);
				}
			}
		};

		return { buffer, flushPending };
	}, [form, onChange]);
	const buffer = engine.buffer;

	// The two exits that are not a blur. An effect event, so both read the CURRENT engine without
	// re-running when it is rebuilt (it is rebuilt whenever the parent passes a new `onChange`).
	const leave = useEffectEvent(() => engine.flushPending());
	// The card handed a different config — another node, as the rail follows the subject without
	// remounting. A LAYOUT effect, because react-hook-form re-seeds the buffer from `values` in a
	// plain effect of the same commit: this runs first, while the buffer still holds what was typed.
	// Compared by content, so a parent that rebuilds an equal config object flushes nothing.
	const seen = useRef(config);
	useLayoutEffect(() => {
		if (seen.current === config) return;
		const same = JSON.stringify(seen.current) === JSON.stringify(config);
		seen.current = config;
		if (!same) leave();
	}, [config]);
	// The card unmounting under a focused field: the rail closes, or the view changes.
	useLayoutEffect(() => () => leave(), []);

	// Conditionals (`visibleWhen` / `unavailableWhen`) and the option resolvers read the BUFFERED
	// values, so a section that appears when a toggle flips appears on the flip, not on the commit.
	const ctx: FieldCtx = {
		provider,
		config: values,
		caps: capabilities ?? NO_CAPABILITIES,
	};
	ctxRef.current = ctx;
	// W4 — validate against the DB-derived per-node schema so what the form accepts conforms to what
	// the DB stores. A pure function of the buffered values, so an error can never lag the input.
	const errors = useMemo(
		() => (kind ? validateNodeConfig(kind, values) : {}),
		[kind, values],
	);
	// Every card reads in the same order — Essentials, Sizing, Security, Advanced — whatever order
	// its schema happens to be written in. See section-order.ts.
	const sections = useMemo(() => sortSections(schema.sections), [schema.sections]);
	return (
		<div className="space-y-3">
			{sections.map((section) => (
				<Section
					// Keyed by kind as well: the rail re-renders this card for another node without
					// remounting it, and a group's first-view state belongs to the kind it was taken on.
					key={`${kind ?? ""}:${section.id}`}
					section={section}
					ctx={ctx}
					buffer={buffer}
					errors={errors}
					kind={kind}
				/>
			))}
		</div>
	);
}
