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
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { useTranslations } from "next-intl";
import { z } from "zod";

/**
 * How much stands between the click and the action.
 *
 * `confirm` is a yes/no question. `destroy` is for what removes a whole resource: the dialog lists
 * the `consequences` and the primary button stays disabled until `subject` (the resource's name)
 * has been typed.
 */
export type ConfirmSeverity =
	| { level: "confirm" }
	| { level: "destroy"; subject: string; consequences: readonly string[] };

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
	/** True while something in `gate` still blocks the confirmation. */
	blocked?: boolean;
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
	blocked = false,
	mutation,
	variables,
	run,
}: ConfirmActionProps<V>) {
	const t = useTranslations("shell.confirm");
	const working = pendingLabel ?? t("working");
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
			<AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-x-hidden overflow-y-auto wrap-anywhere">
				<AlertDialogHeader>
					<AlertDialogTitle>{title}</AlertDialogTitle>
					<AlertDialogDescription>{description}</AlertDialogDescription>
				</AlertDialogHeader>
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
				{severity.level === "destroy" ? (
					<TypedConfirmation
						subject={severity.subject}
						consequences={severity.consequences}
						confirmLabel={confirmLabel}
						pendingLabel={working}
						pending={pending}
						blocked={blocked}
						onConfirm={confirm}
					/>
				) : (
					<AlertDialogFooter>
						<AlertDialogCancel disabled={pending}>{cancelLabel ?? t("cancel")}</AlertDialogCancel>
						<Button
							variant="destructive"
							disabled={pending || blocked}
							aria-busy={pending}
							onClick={confirm}
						>
							{pending ? working : confirmLabel}
						</Button>
					</AlertDialogFooter>
				)}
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
							disabled={!matches || pending || blocked}
							aria-busy={pending}
						>
							{pending ? pendingLabel : confirmLabel}
						</Button>
					</AlertDialogFooter>
				</form>
			</Form>
		</>
	);
}
