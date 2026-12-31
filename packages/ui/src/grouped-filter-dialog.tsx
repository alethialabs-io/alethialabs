"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A generic multi-select filter whose options are too many for a dropdown: a trigger opens a
// framed `lg` Dialog (680px) of option groups laid out two to a row, every option visible at once.
// The Activity log's event-type filter is the first caller (2026-12-31 design, Δ2: no side sheets).
//
// THE SELECTION IS A DRAFT UNTIL IT IS APPLIED. Opening copies the applied value into a draft;
// checking options edits only the draft; the footer's primary button commits it with ONE
// `onChange`, Cancel (or Escape, or the close button) drops it, and Clear empties the draft. A
// dialog covers the list it filters, so applying each click as it happened changed rows nobody
// could see and refetched once per click. The primary button's words come from the caller
// (`applyLabel`), so it can say what it will show.
//
// A group header keeps its select-all box (the sheet this replaced had one per group), and an
// option's `count` renders through `CountFigure`, the facet count every other filter primitive shares.
// Option-based and domain-free: the caller passes `groups` + `value` + `onChange`.

import { Check, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "./badge";
import { Button } from "./button";
import { CountFigure, rowAccessibleName } from "./count-pill";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "./dialog";
import { cn } from "./utils";

/** One checkable option. */
export interface GroupedFilterOption {
	value: string;
	label: string;
	/** How many rows this option covers in the UNFILTERED universe (the filter standard's facet
	 *  count), rendered as the option's trailing figure. Omit while it is unknown. */
	count?: number;
}

/** One titled group of options. */
export interface GroupedFilterGroup {
	label: string;
	options: GroupedFilterOption[];
}

/** The dialog's own words, for a screen in another language; each defaults to its English. */
export interface GroupedFilterWords {
	/** The footer's secondary button, which drops the draft. */
	cancel: string;
	/** The footer's left button, which empties the draft. */
	clear: string;
	/** A group's select-all box, when not every option in it is checked. */
	selectAll: string;
	/** A group's select-all box, when every option in it is checked. */
	deselectAll: string;
	/** The primary button when the caller gives no `applyLabel`. */
	apply: string;
}

const DEFAULT_WORDS: GroupedFilterWords = {
	cancel: "Cancel",
	clear: "Clear",
	selectAll: "Select all",
	deselectAll: "Deselect all",
	apply: "Apply",
};

interface GroupedFilterDialogProps {
	/** The trigger's text. */
	label: string;
	icon?: LucideIcon;
	groups: GroupedFilterGroup[];
	/** The APPLIED selection. */
	value: string[];
	/** Called once, with the whole draft, when the primary button is pressed. */
	onChange: (next: string[]) => void;
	/** The dialog's title; defaults to `label`. */
	title?: string;
	description?: string;
	/** The primary button's words for the draft as it stands, so it can say what applying shows. */
	applyLabel?: (draft: readonly string[]) => string;
	words?: Partial<GroupedFilterWords>;
}

/** A small grayscale checkbox box. Drawing only: the button around it carries the state. */
function CheckBox({ on }: { on: boolean }) {
	return (
		<span
			aria-hidden
			className={cn(
				"flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
				on ? "border-text-primary bg-text-primary text-surface" : "border-border",
			)}
		>
			{on && <Check size={11} />}
		</span>
	);
}

/** One titled group of checkable options, with its select-all box. */
function Group({
	group,
	selected,
	words,
	onToggle,
	onToggleAll,
}: {
	group: GroupedFilterGroup;
	selected: Set<string>;
	words: GroupedFilterWords;
	onToggle: (v: string) => void;
	onToggleAll: (values: string[], on: boolean) => void;
}) {
	const values = group.options.map((o) => o.value);
	const allOn = values.length > 0 && values.every((v) => selected.has(v));
	return (
		<fieldset className="min-w-0">
			<legend className="flex w-full items-center gap-2 pb-1">
				<button
					type="button"
					aria-label={`${allOn ? words.deselectAll : words.selectAll}: ${group.label}`}
					onClick={() => onToggleAll(values, !allOn)}
				>
					<CheckBox on={allOn} />
				</button>
				<span className="text-ui-md font-medium text-text-primary">{group.label}</span>
			</legend>
			<div className="flex flex-col">
				{group.options.map((o) => {
					const on = selected.has(o.value);
					return (
						<button
							key={o.value}
							type="button"
							// A toggle button's on/off state is `aria-pressed` (#6734); the check box is
							// drawing only. The name carries the count the row trails.
							aria-pressed={on}
							aria-label={o.count !== undefined ? rowAccessibleName(o.label, o.count) : undefined}
							onClick={() => onToggle(o.value)}
							className="flex items-center gap-2 rounded-sm px-1.5 py-1 text-left transition-colors hover:bg-surface-muted"
						>
							<CheckBox on={on} />
							<span className="text-ui-md text-text-secondary">{o.label}</span>
							{o.count !== undefined && (
								<CountFigure className="ml-auto shrink-0">{String(o.count)}</CountFigure>
							)}
						</button>
					);
				})}
			</div>
		</fieldset>
	);
}

/** A framed dialog of multi-select option groups whose selection applies on its primary button. */
export function GroupedFilterDialog({
	label,
	icon: Icon,
	groups,
	value,
	onChange,
	title,
	description,
	applyLabel,
	words: wordsIn,
}: GroupedFilterDialogProps) {
	const words: GroupedFilterWords = { ...DEFAULT_WORDS, ...wordsIn };
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<string[]>(value);
	const selected = new Set(draft);
	const applied = value.length;

	/** Open (seeding the draft from the applied value) or close (dropping the draft). */
	function onOpenChange(next: boolean) {
		if (next) setDraft(value);
		setOpen(next);
	}
	/** Flip one option in the draft. */
	function toggle(v: string) {
		setDraft((d) => (d.includes(v) ? d.filter((x) => x !== v) : [...d, v]));
	}
	/** Check or uncheck every option of a group in the draft. */
	function toggleAll(values: string[], on: boolean) {
		setDraft((d) => {
			const next = new Set(d);
			for (const v of values) {
				if (on) next.add(v);
				else next.delete(v);
			}
			return [...next];
		});
	}
	/** Commit the draft and close. */
	function apply() {
		onChange(draft);
		setOpen(false);
	}

	return (
		<>
			<Button variant="outline" size="sm" className="gap-1.5" onClick={() => onOpenChange(true)}>
				{Icon && <Icon size={14} />}
				{label}
				{applied > 0 && (
					<Badge
						variant="secondary"
						className="ml-0.5 h-4 min-w-4 justify-center rounded-full px-1 font-mono text-ui-3xs"
					>
						{applied}
					</Badge>
				)}
			</Button>
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle className="text-ui-lg">{title ?? label}</DialogTitle>
						{description && <DialogDescription className="text-ui-sm">{description}</DialogDescription>}
					</DialogHeader>
					<DialogBody>
						{/* Two groups to a row from `sm`, in the order given; one column on a phone. */}
						<div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
							{groups.map((g) => (
								<Group
									key={g.label}
									group={g}
									selected={selected}
									words={words}
									onToggle={toggle}
									onToggleAll={toggleAll}
								/>
							))}
						</div>
					</DialogBody>
					<DialogFooter className="sm:justify-between">
						<Button variant="ghost" size="sm" disabled={draft.length === 0} onClick={() => setDraft([])}>
							{words.clear}
						</Button>
						<div className="flex flex-col-reverse gap-2 sm:flex-row">
							<Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
								{words.cancel}
							</Button>
							<Button size="sm" onClick={apply}>
								{applyLabel ? applyLabel(draft) : words.apply}
							</Button>
						</div>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
