"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's one confirmation in front of an action that cannot be taken back.
//
// The dialog OWNS the three things every caller used to wire by hand, and wired differently:
//
// - pending: while the confirmed action runs the primary button shows `pendingLabel` and is
//   disabled (the double-submit guard), and Cancel and Escape do nothing;
// - close on success: the dialog calls `onOpenChange(false)` itself once the action has succeeded,
//   so a caller cannot forget to;
// - stay open on failure: a refused or failed action leaves the question on screen, beside the
//   toast or inline sentence that says why.
//
// What is confirmed is given in one of two forms. A write that goes through the mutation contract
// passes `mutation` and `variables` (`useActionMutation`'s result). Anything else passes `run`: a
// function that is done when it returns, or when the promise it returns settles. A `run` that
// resolves `false`, or rejects, counts as a failure.
//
// Focus (feedback system #10094, SPEC §5.7 rule 4): a yes/no question opens on Cancel, never on the
// destructive button; a typed one opens on its field. On close, focus goes back to what opened it,
// and when that was a menu item that unmounted with its menu, to the menu's own button.

import { zodResolver } from "@hookform/resolvers/zod";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@repo/ui/alert-dialog";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { cn } from "@repo/ui/utils";
import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { useTranslations } from "next-intl";
import { z } from "zod";

/**
 * How much stands between the click and the action: the confirmation ladder's dialog rungs
 * (`destructive-actions.yaml` `rung:`).
 *
 * `confirm` (rung 1) is a yes/no question. `typed` (rung 2) adds a field the subject's name is typed
 * into, for what locks people out or breaks something outside Alethia. `destroy` (rung 3) is for what
 * removes a whole resource: the dialog also lists the `consequences`. In both typed rungs the primary
 * button stays disabled until `subject` has been typed.
 */
export type ConfirmSeverity =
	| { level: "confirm" }
	| { level: "typed"; subject: string }
	| { level: "destroy"; subject: string; consequences: readonly string[] };

/** The last focused element outside any dialog, and the last one outside a menu too. */
const focusTrail: { outside: Element | null; outsideMenu: Element | null } = { outside: null, outsideMenu: null };
let trailInstalled = false;

/** Starts recording where focus was before a dialog opened. Once per page; focus events only. */
function installFocusTrail(): void {
	if (trailInstalled || typeof document === "undefined") return;
	trailInstalled = true;
	document.addEventListener(
		"focusin",
		(event) => {
			const target = event.target;
			if (!(target instanceof Element) || target.closest('[role="alertdialog"],[role="dialog"]')) return;
			focusTrail.outside = target;
			if (!target.closest('[role="menu"]')) focusTrail.outsideMenu = target;
		},
		true,
	);
}

/** Where focus was when a confirmation opened: what opened it, and the button of the menu it was in. */
export interface FocusOrigin {
	trigger: Element | null;
	menuButton: Element | null;
}

/** Reads the origin at the moment a confirmation opens. */
function captureOrigin(): FocusOrigin {
	const active = typeof document === "undefined" ? null : document.activeElement;
	const inDialog = active?.closest('[role="alertdialog"],[role="dialog"]') ?? null;
	const trigger = active && active !== document.body && !inDialog ? active : focusTrail.outside;
	const inMenu = trigger?.closest('[role="menu"]') ?? null;
	return { trigger, menuButton: inMenu ? focusTrail.outsideMenu : null };
}

/**
 * Where focus goes when a confirmation closes: the element that opened it while it is still on the
 * page; else, when that was a menu item that unmounted with its menu, the menu's own button; else the
 * dialog's default. A focusable `HTMLElement` is required: focus cannot land on anything else.
 */
export function focusReturnTarget(origin: FocusOrigin): HTMLElement | true {
	for (const candidate of [origin.trigger, origin.menuButton]) {
		if (candidate instanceof HTMLElement && candidate.isConnected) return candidate;
	}
	return true;
}

/**
 * The part of a mutation the dialog drives. The result of `useActionMutation` satisfies it; a
 * mutation whose action takes no input is given `{}` as its variables.
 */
export interface ConfirmableMutation<V> {
	/** True while a call is in flight. */
	isPending: boolean;
	/** Starts the call; `onSuccess` and `onSettled` run after the mutation's own handling. */
	mutate: (
		variables: V,
		options?: { onSuccess?: () => void; onSettled?: () => void },
	) => void;
}

interface ConfirmActionBase {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: string;
	/** The primary button's text. */
	confirmLabel: string;
	/** The primary button's text while the action runs. */
	pendingLabel?: string;
	/**
	 * The safe button's text, when "Cancel" would be ambiguous — a dialog about cancelling a job says
	 * what keeping it means ("Keep it running"). Defaults to the shared "Cancel"; the typed `destroy`
	 * confirmation always keeps it.
	 */
	cancelLabel?: string;
	severity: ConfirmSeverity;
	/**
	 * What must be resolved before this can be confirmed (#6927): rendered between the description and
	 * the confirmation, in a polite live region so a change in it is announced. While `blocked`, the
	 * typed field and the confirm button stay disabled — the server re-checks on confirm regardless.
	 */
	gate?: ReactNode;
	/**
	 * The gate region's accessible name. Defaults to "What must be resolved first", which suits a
	 * blocker list; a gate that only informs (who switching enforced SSO on would lock out, #8650)
	 * names itself.
	 */
	gateLabel?: string;
	/**
	 * Why the last confirm did not go through, when it was not the person's doing (SPEC §2 row 6):
	 * a `RegionNotice` or a `Notice tone="problem"`, shown above the buttons while the dialog stays
	 * open. A `mutation` passed with `useActionMutation({ region })` writes it there.
	 */
	notice?: ReactNode;
	/** True while something in `gate` still blocks the confirmation. */
	blocked?: boolean;
	/**
	 * Why the confirmation cannot be given yet, in one line, when `gate` lists what blocks it. While
	 * `blocked` and set, a typed confirmation drops its field and its consequences, which could never
	 * be used in this state, and the reason is written beside the disabled primary button (visible
	 * text, which the button's description points at; never a hover-only tooltip). The field comes
	 * back once nothing blocks. Leave it unset while the gate is still loading.
	 */
	blockedReason?: string;
	/**
	 * What the question is about, between the title and the description: a before-and-after pair, the
	 * value being changed. Plain content, not a live region.
	 */
	detail?: ReactNode;
	/**
	 * The primary button's look on a yes/no question. `destructive` (the default) for what removes or
	 * revokes; `default` for a change the person asked for that has one consequence worth a pause, such
	 * as a new address that old links will not follow.
	 */
	confirmVariant?: "destructive" | "default";
	/**
	 * A wider dialog, for a gate whose rows carry a name, a status and an action on one line. It is
	 * also sectioned: the title in a band of its own above a divider, the description and the gate in
	 * the body, and the actions below a second divider, so a long list reads as the dialog's body.
	 */
	wide?: boolean;
	/**
	 * Where focus goes on close, when it is not what opened the dialog (a dialog opened from a row
	 * that the action removes). Default: the opener, or its menu's button.
	 */
	returnFocusTo?: RefObject<HTMLElement | null>;
}

/** What the primary button does: a contract mutation, or a plain function. */
type ConfirmSource<V> =
	| {
			/** The write to run on confirm. */
			mutation: ConfirmableMutation<V>;
			/** Its input; `null` while there is nothing to act on (the dialog is closed). */
			variables: NoInfer<V> | null;
			run?: never;
	  }
	| {
			/**
			 * Runs on confirm. Done when it returns, or when the promise it returns settles;
			 * resolving `false` or rejecting keeps the dialog open.
			 */
			run: () => unknown;
			mutation?: never;
			variables?: never;
	  };

export type ConfirmActionProps<V = never> = ConfirmActionBase & ConfirmSource<V>;

/** A confirmation that runs the action itself and closes only when it has succeeded. */
export function ConfirmAction<V = never>({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	pendingLabel,
	cancelLabel,
	severity,
	gate,
	gateLabel,
	notice,
	blocked = false,
	blockedReason,
	detail,
	confirmVariant = "destructive",
	wide = false,
	returnFocusTo,
	mutation,
	variables,
	run,
}: ConfirmActionProps<V>) {
	const t = useTranslations("shell.confirm");
	const cancelRef = useRef<HTMLButtonElement>(null);
	const origin = useRef<FocusOrigin>({ trigger: null, menuButton: null });
	useEffect(installFocusTrail, []);
	// Before the dialog takes focus: layout effects run before the popup's focus move is painted, and
	// one that runs late reads focus already inside the dialog and falls back to the trail.
	useLayoutEffect(() => {
		if (open) origin.current = captureOrigin();
	}, [open]);
	const working = pendingLabel ?? t("working");
	const blockedReasonId = useId();
	const [running, setRunning] = useState(false);
	const pending = mutation ? mutation.isPending : running;
	// Set on the click itself, because `pending` only changes on the next render. Cleared when the
	// call settles; a call that starts and settles between two renders never shows as `pending`, so
	// the effect alone would leave it set.
	const started = useRef(false);
	useEffect(() => {
		if (!pending) started.current = false;
	}, [pending]);

	/** Runs the confirmed action once, and closes the dialog when it has succeeded. */
	const confirm = () => {
		if (blocked || pending || started.current) return;
		if (mutation) {
			if (variables == null) return;
			started.current = true;
			mutation.mutate(variables, {
				onSuccess: () => onOpenChange(false),
				onSettled: () => {
					started.current = false;
				},
			});
			return;
		}
		if (!run) return;
		const result: unknown = run();
		if (!(result instanceof Promise)) {
			if (result !== false) onOpenChange(false);
			return;
		}
		started.current = true;
		setRunning(true);
		void result
			.then(
				(outcome: unknown) => {
					if (outcome !== false) onOpenChange(false);
				},
				() => {
					// The action has already said what went wrong; the question stays on screen.
				},
			)
			.finally(() => {
				started.current = false;
				setRunning(false);
			});
	};

	// What sits between the title and the actions: the gate, a notice and the typed confirmation.
	const body = (
		<>
			{/* The gate scrolls on its own, so a long blocker list (an org with dozens of live
			    environments) never pushes Cancel and the confirmation below the viewport. It is a
			    focusable, named region so a keyboard can scroll it too. */}
			{gate ? (
				<div
					aria-live="polite"
					role="region"
					aria-label={gateLabel ?? t("gate")}
					tabIndex={0}
					className="max-h-[40dvh] overflow-y-auto"
				>
					{gate}
				</div>
			) : null}
			{notice}
			{severity.level !== "confirm" && blocked && blockedReason ? null : severity.level !== "confirm" ? (
				<TypedConfirmation
					subject={severity.subject}
					consequences={severity.level === "destroy" ? severity.consequences : []}
					confirmLabel={confirmLabel}
					pendingLabel={working}
					pending={pending}
					blocked={blocked}
					onConfirm={confirm}
				/>
			) : null}
		</>
	);

	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => {
				if (!next && pending) return;
				onOpenChange(next);
			}}
		>
			{/* Never wider than itself (beta run 2026-12-21): a consequence or a subject can be one
			    unbroken token — a resource address such as
			    `module.eks[0].module.eks.module.eks_managed_node_group["eks_workers"].aws_eks_node_group.this[0]`
			    — whose min-content width stretched the dialog's grid column past the dialog, so it
			    scrolled sideways and Cancel and the confirm button left the screen. `wrap-anywhere`
			    lets such a token break, which also lowers its min-content width, so the column holds;
			    `overflow-x-hidden` makes sideways scrolling impossible rather than merely unlikely. */}
			<AlertDialogContent
				className={cn(
					"max-h-[calc(100dvh-2rem)] overflow-x-hidden overflow-y-auto wrap-anywhere",
					wide && "gap-0 p-0 data-[size=default]:sm:max-w-2xl",
				)}
				// A yes/no question opens on Cancel; a typed one on its field (the first input).
				initialFocus={severity.level === "confirm" ? cancelRef : true}
				finalFocus={() => returnFocusTo?.current ?? focusReturnTarget(origin.current)}
			>
				{wide ? (
					<AlertDialogHeader className="border-b border-border px-6 py-4">
						<AlertDialogTitle>{title}</AlertDialogTitle>
						{detail}
					</AlertDialogHeader>
				) : (
					<AlertDialogHeader>
						<AlertDialogTitle>{title}</AlertDialogTitle>
						{detail}
						<AlertDialogDescription>{description}</AlertDialogDescription>
					</AlertDialogHeader>
				)}
				{wide ? (
					<div className="grid min-w-0 gap-4 px-6 py-4">
						<AlertDialogDescription>{description}</AlertDialogDescription>
						{body}
					</div>
				) : (
					body
				)}
				{severity.level !== "confirm" && blocked && blockedReason ? (
					// Blocked, with the list above saying why: no field that could never be used, and no
					// consequences of a delete that cannot happen yet. Why the button is off is written
					// beside it, and the button's description points at that text.
					<AlertDialogFooter className={cn("sm:items-center", wide && "border-t border-border px-6 py-4")}>
						<p id={blockedReasonId} className="order-last m-0 text-ui-sm text-text-secondary sm:order-none sm:mr-auto">
							{blockedReason}
						</p>
						<AlertDialogCancel disabled={pending}>{t("cancel")}</AlertDialogCancel>
						<Button variant="destructive" disabled aria-describedby={blockedReasonId}>
							{confirmLabel}
						</Button>
					</AlertDialogFooter>
				) : severity.level === "confirm" ? (
					<AlertDialogFooter className={cn(wide && "border-t border-border px-6 py-4")}>
						<AlertDialogCancel ref={cancelRef} disabled={pending}>
							{cancelLabel ?? t("cancel")}
						</AlertDialogCancel>
						<Button variant={confirmVariant} disabled={blocked} pending={pending} onClick={confirm}>
							{pending ? working : confirmLabel}
						</Button>
					</AlertDialogFooter>
				) : null}
			</AlertDialogContent>
		</AlertDialog>
	);
}

interface TypedConfirmationProps {
	subject: string;
	consequences: readonly string[];
	confirmLabel: string;
	pendingLabel: string;
	pending: boolean;
	/** True while something still blocks the confirmation: the field and the button stay disabled. */
	blocked: boolean;
	onConfirm: () => void;
}

/**
 * The body of a `destroy` confirmation: what goes, and a field the resource's name is typed into.
 * Mounted with the dialog's content, so each opening starts with an empty field.
 */
function TypedConfirmation({
	subject,
	consequences,
	confirmLabel,
	pendingLabel,
	pending,
	blocked,
	onConfirm,
}: TypedConfirmationProps) {
	const t = useTranslations("shell.confirm");
	const schema = useMemo(
		() =>
			z.object({
				confirmation: z
					.string()
					.refine(
						(value) => subject !== "" && value.trim() === subject,
						t("typeExactly", { subject }),
					),
			}),
		[subject, t],
	);
	const form = useForm<z.infer<typeof schema>>({
		resolver: zodResolver(schema),
		defaultValues: { confirmation: "" },
	});
	const typed = useWatch({ control: form.control, name: "confirmation" });
	const matches = schema.safeParse({ confirmation: typed }).success;

	return (
		<>
			{/* The list scrolls on its own, like the gate, so a long one never pushes the typed field
			    and the actions below the dialog's own scroll. Each item breaks anywhere: a resource
			    address has no spaces to wrap at. Focusable and named so a keyboard can scroll it. */}
			{consequences.length > 0 && (
				<div
					role="region"
					aria-label={t("consequences")}
					tabIndex={0}
					data-slot="confirm-consequences"
					className="max-h-[40dvh] min-w-0 overflow-y-auto"
				>
					<ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
						{consequences.map((consequence) => (
							<li key={consequence} className="min-w-0 wrap-anywhere">
								{consequence}
							</li>
						))}
					</ul>
				</div>
			)}
			<Form {...form}>
				<form onSubmit={form.handleSubmit(onConfirm)} className="grid gap-4">
					<FormField
						control={form.control}
						name="confirmation"
						render={({ field }) => (
							<FormItem>
								<FormLabel className="text-ui-md font-normal">
									<span className="min-w-0 wrap-anywhere">
										{t.rich("typeToConfirm", {
											subject: () => <span className="font-mono font-medium">{subject}</span>,
										})}
									</span>
								</FormLabel>
								<FormControl>
									<Input
										autoComplete="off"
										spellCheck={false}
										{...field}
										disabled={pending || blocked}
									/>
								</FormControl>
							</FormItem>
						)}
					/>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={pending}>{t("cancel")}</AlertDialogCancel>
						<Button
							type="submit"
							variant="destructive"
							disabled={!matches || blocked}
							pending={pending}
						>
							{pending ? pendingLabel : confirmLabel}
						</Button>
					</AlertDialogFooter>
				</form>
			</Form>
		</>
	);
}
