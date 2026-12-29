"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The parts every Evidence window is built from (MODALS.md, beside the spec): a framed `Dialog`
// (`lg` 680px / `xl` 880px — header bar, a body that scrolls on its own, footer bar), a header that
// names the OBJECT (cloud mark tile, title, one line of scope, at most one status word), a verdict
// band that answers the window's question first, facts as a definition list in small groups, and
// identifiers in mono, truncated in the middle with Copy — never wrapped. Facts are flat hairline
// rows and group labels are sentence case, as the mockup draws them. Nothing here knows about
// receipts or drift; the windows compose it.

import { CopyButton } from "@repo/ui/copy-button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { cn } from "@repo/ui/utils";
import { ChevronLeft } from "lucide-react";
import { useTranslations } from "next-intl";
import { type ReactNode, useId } from "react";
import { checkKey } from "@/lib/evidence/check-names";

/** The window shell: open while mounted, closes through `onClose` (Esc, ✕, the backdrop). */
export function EvidenceDialog({
	size = "lg",
	narrow = false,
	onClose,
	labelledBy,
	children,
	role,
}: {
	size?: "lg" | "xl";
	/** A confirmation: the framed window at 480px, as the mockup's small alert dialogs are. */
	narrow?: boolean;
	onClose: () => void;
	/** Not needed: base-ui wires the title; kept for windows whose title is not a `DialogTitle`. */
	labelledBy?: string;
	children: ReactNode;
	role?: "dialog" | "alertdialog";
}) {
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			{/* `role` only when asked: an explicit undefined would erase the popup's own role="dialog". */}
			<DialogContent
				size={size}
				className={narrow ? "sm:max-w-[480px]" : undefined}
				aria-labelledby={labelledBy}
				{...(role ? { role } : {})}
				data-evidence-dialog=""
			>
				{children}
			</DialogContent>
		</Dialog>
	);
}

/** A cloud's mark in a hairline square tile — the header's identity. */
export function CloudMark({ provider, size = 36 }: { provider: string | null; size?: number }) {
	return (
		<span
			aria-hidden
			style={{ width: size, height: size }}
			className="flex shrink-0 items-center justify-center rounded-sm border border-border bg-background"
		>
			{provider ? <ProviderIcon provider={provider} size={Math.round(size * 0.55)} decorative /> : null}
		</span>
	);
}

/**
 * The header bar: Back (a second step, or "‹ History"), the mark, the object as the title, one line
 * of scope, and at most one status word at the right.
 */
export function EvidenceDialogHeader({
	provider,
	title,
	scope,
	status,
	back,
}: {
	provider?: string | null;
	title: ReactNode;
	scope: ReactNode;
	status?: ReactNode;
	back?: { label: string; onBack: () => void };
}) {
	return (
		<DialogHeader className="flex-row items-start gap-3 text-left">
			{back ? (
				<button
					type="button"
					onClick={back.onBack}
					className="-ml-1 mt-1.5 inline-flex shrink-0 items-center gap-0.5 rounded-sm text-ui-sm text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
				>
					<ChevronLeft className="size-3.5" aria-hidden />
					{back.label}
				</button>
			) : null}
			{provider !== undefined ? <CloudMark provider={provider} /> : null}
			<div className="min-w-0 flex-1">
				<DialogTitle className="text-ui-lg font-medium leading-snug">{title}</DialogTitle>
				<DialogDescription className="mt-0.5 truncate text-ui-sm text-text-secondary">{scope}</DialogDescription>
			</div>
			{status ? <div className="mt-1 shrink-0">{status}</div> : null}
		</DialogHeader>
	);
}

/** The scrolling body. */
export function EvidenceDialogBody({ children, className }: { children: ReactNode; className?: string }) {
	return <DialogBody className={cn("space-y-6", className)}>{children}</DialogBody>;
}

/**
 * The footer bar: a fact about the whole window at the far left (never an instruction), the actions
 * at the right, the primary last.
 */
export function EvidenceDialogFooter({ aside, children }: { aside?: ReactNode; children: ReactNode }) {
	return (
		<DialogFooter className="sm:justify-between">
			<p className="text-ui-sm text-text-secondary">{aside}</p>
			<div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">{children}</div>
		</DialogFooter>
	);
}

/** The seal a verdict band draws: solid when it holds, dashed when it is absent, ringed when it warns. */
export type SealKind = "holds" | "absent" | "stopped" | "warn";

/**
 * The verdict band: the one sentence that answers the window's question, in the larger rung, with a
 * seal. `detail` is the honest second sentence; `chip` an identifier that goes with it (a key id).
 */
export function VerdictBand({
	seal,
	icon,
	title,
	detail,
	chip,
}: {
	seal: SealKind;
	icon: ReactNode;
	title: ReactNode;
	detail?: ReactNode;
	chip?: ReactNode;
}) {
	return (
		<section className="flex items-start gap-3.5" data-verdict={seal}>
			<span
				aria-hidden
				className={cn(
					"flex size-8 shrink-0 items-center justify-center rounded-full [&_svg]:size-4",
					seal === "holds" && "bg-text-primary text-background",
					seal === "stopped" && "bg-text-primary text-background",
					seal === "warn" && "border-2 border-text-primary text-text-primary",
					seal === "absent" && "border border-dashed border-border-strong text-text-secondary",
				)}
			>
				{icon}
			</span>
			<div className="min-w-0 flex-1">
				<p className="text-ui-lg font-medium leading-snug text-text-primary">{title}</p>
				{detail ? <p className="mt-1 text-ui-md leading-relaxed text-text-secondary">{detail}</p> : null}
				{chip ? <div className="mt-2">{chip}</div> : null}
			</div>
		</section>
	);
}

/**
 * The small label over a group inside a window (a group label, not an outline heading): sentence
 * case at 12px/500 in primary ink, the mockup's field label — never an uppercase eyebrow.
 */
const GROUP_LABEL = "mb-2 text-ui-sm font-medium text-text-primary";

/**
 * A group of facts under a small label: a definition list, at most a handful of rows. The label names
 * the group (`role="group"` + `aria-labelledby`) rather than adding a rung to the outline: a window's
 * one heading is its title, and four sub-headings inside it would be read as four sections.
 */
export function FactGroup({ label, children }: { label?: ReactNode; children: ReactNode }) {
	const id = useId();
	return (
		<div role="group" aria-labelledby={label ? id : undefined}>
			{label ? (
				<p id={id} className={GROUP_LABEL}>
					{label}
				</p>
			) : null}
			<dl>{children}</dl>
		</div>
	);
}

/**
 * One fact: the term in a fixed column, the value in sentence text, a hairline under the row — flat
 * rows, as the mockup draws them, not a boxed table. Stacks under 520px.
 */
export function Fact({ term, children }: { term: ReactNode; children: ReactNode }) {
	return (
		<div className="grid gap-1 border-b border-border-faint py-2.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-0">
			<dt className="text-ui-md text-text-secondary">{term}</dt>
			<dd className="min-w-0 text-ui-md text-text-primary">{children}</dd>
		</div>
	);
}

/** Truncates an identifier in the middle: the first and last `keep` characters around an ellipsis. */
export function middleTruncate(value: string, keep = 8): string {
	return value.length <= keep * 2 + 1 ? value : `${value.slice(0, keep)}…${value.slice(-keep)}`;
}

/** An identifier: mono, truncated in the middle (the full value in its title), with Copy. */
export function MonoId({ value, keep = 8, copy = true }: { value: string; keep?: number; copy?: boolean }) {
	return (
		<span className="inline-flex max-w-full items-center gap-1.5 align-middle">
			<code title={value} className="truncate font-mono text-ui-sm text-text-primary">
				{middleTruncate(value, keep)}
			</code>
			{copy ? <CopyButton text={value} /> : null}
		</span>
	);
}

/** A one-line notice inside a window: a fact the reader should not miss, never an instruction alone. */
export function WindowNote({ children }: { children: ReactNode }) {
	return (
		<p className="rounded-md border border-dashed border-border-strong px-3.5 py-2.5 text-ui-sm leading-relaxed text-text-secondary">
			{children}
		</p>
	);
}

/**
 * The plain name of a check for a control id (en + bg, `evidence.checks`). A control the name map does
 * not know reads by the title the report gave it, and only by its bare id when it has none: an id is
 * what the catalog calls it, not what a person does.
 */
export function useCheckName(): (controlId: string, title?: string) => string {
	const t = useTranslations("evidence.checks");
	return (controlId, title) => {
		const key = checkKey(controlId);
		return key ? t(`${key}.name`) : title?.trim() || controlId;
	};
}
