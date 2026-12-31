"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings → Billing → "Guest passes" (#8004, gift-design SPEC §3.1), for members with the billing
// permission, reshaped by the org-settings design of 2026-12-31 (billing Δ9, Δ10):
//
//   · one line says the count — "1 of 3 passes left this month. New passes on 1 May 2028." — and the
//     table lists only the passes GIVEN (date, status, one detail), with Cancel pass in a sent row's
//     menu. Ten identical "Unused" rows were a table of nothing. None given: an EmptyState instead.
//   · one button, "Give a pass", opens one dialog with one choice: Email it, or Copy a link.
//   · an organization that cannot give passes (Hobby, a trial, granted Enterprise with no contract)
//     has NO section. The empty state it used to get — "Guest passes come with Pro and Enterprise" —
//     read as wrong to an Enterprise org, and repeated the plan card's upsell.
//
// The list is bounded by the plan's monthly allowance (3 on Pro, 10 on Enterprise), which is why it
// does not page (`list-standard/guest-passes.json`).
//
// THE CODE IS SHOWN ONCE. "Copy a link" issues a pass and shows its link in the dialog, once, with a
// copy button (and puts it on the clipboard where the browser allows); the server keeps only a hash.
// "Email it" issues and sends in one server step (`emailGuestPass`), so the code never reaches the
// browser at all. A pass already given can be cancelled, which gives the allowance back.

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { MoreHorizontal } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { copyText } from "@repo/ui/copy-text";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { Notice } from "@repo/ui/notice";
import { notify } from "@repo/ui/notify";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { issueGuestPassCode, revokeGuestPassCode } from "@/app/server/actions/gifts";
import { emailGuestPass } from "@/app/server/actions/guest-pass-email";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { DataTable } from "@/components/data-table";
import { SettingsSection } from "@/components/settings/settings-ui";
import { orpc } from "@/lib/rpc/client";
import {
	type GivenPassRow,
	givenPassRows,
	linkWorksUntil,
	PASSES,
	passDay,
	passesLeftLine,
	refusalSentence,
} from "./guest-passes-model";

/** The StatusBadge for a row. */
function RowStatus({ row }: { row: GivenPassRow }) {
	switch (row.kind) {
		case "sent":
			return <StatusBadge status="sent" tier="pending" label={PASSES.sent} />;
		case "redeemed":
			return <StatusBadge status="redeemed" tier="active" label={PASSES.redeemed} />;
		case "expired":
			return <StatusBadge status="expired" tier="disabled" label={PASSES.expired} />;
	}
}

/**
 * The guest-pass section of an organization that may give passes, or nothing for one that may not.
 * `pastDue`: while a payment is due the passes are paused — the section stays, its actions disabled.
 */
export function GuestPassesSection({ pastDue }: { pastDue: boolean }) {
	const queryClient = useQueryClient();
	const allowance = useQuery(orpc.gifts.passAllowance.queryOptions());
	const passes = useQuery(orpc.gifts.passes.queryOptions({ input: { limit: 50 } }));
	const [refusal, setRefusal] = useState<string | null>(null);
	const [giving, setGiving] = useState(false);
	const [cancelling, setCancelling] = useState<string | null>(null);

	/** Re-reads the allowance and the list after a pass was given or cancelled. */
	const refresh = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.gifts.passAllowance.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.gifts.passes.key() }),
		]);

	if (allowance.isPending || passes.isPending) {
		return (
			<SettingsSection title={PASSES.title}>
				<Skeleton className="h-32 w-full" />
			</SettingsSection>
		);
	}
	if (allowance.isError || passes.isError) {
		return (
			<SettingsSection title={PASSES.title}>
				<Alert role="alert">
					<AlertDescription>{PASSES.loadFailed}</AlertDescription>
				</Alert>
			</SettingsSection>
		);
	}

	const a = allowance.data;
	const paying = a.eligible || (pastDue && a.plan !== "community");
	// Δ10: an organization that cannot give passes has no section — not an upsell under the plan card.
	if (!paying) return null;

	const rows = givenPassRows(a, passes.data.passes);
	const paused = pastDue ? PASSES.paused : null;
	const giveReason = paused ?? (a.remaining <= 0 ? PASSES.allGivenReason : null);
	const columns: ColumnDef<GivenPassRow>[] = [
		{
			id: "given",
			header: PASSES.colGiven,
			enableSorting: false,
			cell: ({ row }) => <span className="text-ui-sm text-text-primary">{row.original.given}</span>,
		},
		{ id: "status", header: PASSES.colStatus, enableSorting: false, cell: ({ row }) => <RowStatus row={row.original} /> },
		{
			id: "detail",
			header: PASSES.colDetail,
			enableSorting: false,
			cell: ({ row }) => <span className="text-ui-sm text-text-secondary">{row.original.detail}</span>,
		},
		{
			id: "actions",
			header: () => <span className="sr-only">{PASSES.colActions}</span>,
			enableSorting: false,
			cell: ({ row }) => {
				const r = row.original;
				if (r.kind !== "sent") return null;
				return (
					<div className="flex justify-end">
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button variant="ghost" size="icon-sm" aria-label={PASSES.rowMenu(r.given)} disabled={paused !== null}>
										<MoreHorizontal aria-hidden />
									</Button>
								}
							/>
							<DropdownMenuContent align="end" className="min-w-40">
								<DropdownMenuItem variant="destructive" onSelect={() => setCancelling(r.passId)}>
									{PASSES.cancel}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				);
			},
		},
	];

	return (
		<SettingsSection
			title={PASSES.title}
			action={
				<DisabledReason reason={giveReason}>
					<Button size="sm" variant="outline" disabled={giveReason !== null} onClick={() => setGiving(true)}>
						{PASSES.give}
					</Button>
				</DisabledReason>
			}
		>
			<p className="mb-3 max-w-prose text-ui-md text-text-tertiary" data-testid="guest-passes-left">
				{passesLeftLine(a, pastDue)}
			</p>
			{refusal ? (
				<div className="mb-3">
					<Notice tone="problem" raised onDismiss={() => setRefusal(null)}>
						{refusal}
					</Notice>
				</div>
			) : null}
			{rows.length === 0 ? (
				<EmptyState className="rounded-lg border border-border" title={PASSES.noneTitle} description={PASSES.noneBody} />
			) : (
				<DataTable columns={columns} data={rows} />
			)}

			<GivePassDialog
				open={giving}
				onOpenChange={setGiving}
				onGiven={async (email) => {
					setRefusal(null);
					if (email) notify.done(PASSES.emailSent(email), { subject: `guest-pass:${email}` });
					await refresh();
				}}
				onRefused={(reason) => setRefusal(reason)}
			/>
			<ConfirmAction
				open={cancelling !== null}
				onOpenChange={(open) => {
					if (!open) setCancelling(null);
				}}
				title={PASSES.cancelTitle}
				description={PASSES.cancelBody}
				confirmLabel={PASSES.cancelConfirm}
				pendingLabel={PASSES.cancelPending}
				severity={{ level: "confirm" }}
				run={async () => {
					if (!cancelling) return false;
					const result = await revokeGuestPassCode({ passId: cancelling });
					await refresh();
					if (!result.ok) {
						setRefusal(refusalSentence(result.reason));
						return true;
					}
					// No toast: the confirmation closes onto the list, which no longer shows the pass.
					return true;
				}}
			/>
		</SettingsSection>
	);
}

const emailSchema = z.object({
	email: z.email(PASSES.emailInvalid),
	note: z.string().trim().max(500, PASSES.noteTooLong),
});

type EmailValues = z.infer<typeof emailSchema>;

/** How the pass is given. */
type Via = "email" | "link";

interface GivePassDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** A pass was given: by email to `email`, or as a link (`null`). */
	onGiven: (email: string | null) => Promise<void>;
	/** The server refused: the sentence goes above the list and the dialog closes. */
	onRefused: (sentence: string) => void;
}

/**
 * "Give a guest pass" (Δ10): one choice — Email it (an address and an optional note; the server issues
 * and sends in one step, so the link is never shown) or Copy a link (issued, then shown here once).
 */
function GivePassDialog({ open, onOpenChange, onGiven, onRefused }: GivePassDialogProps) {
	const form = useForm<EmailValues>({ resolver: zodResolver(emailSchema), defaultValues: { email: "", note: "" } });
	const [via, setVia] = useState<Via>("email");
	const [failed, setFailed] = useState(false);
	const [link, setLink] = useState<{ url: string; until: string } | null>(null);
	// The date the dialog says before anything is issued, read once (the server's expiry is 30 days
	// from the moment it issues — `CODE_TTL_DAYS` — so this is the same day; once a link is issued the
	// dialog says that pass's own expiry instead).
	const [until] = useState(() => linkWorksUntil(new Date()));

	/** Closes the dialog and forgets this opening: the next one starts on Email it, with no link. */
	function close() {
		onOpenChange(false);
		form.reset();
		setVia("email");
		setFailed(false);
		setLink(null);
	}

	const issue = useMutation({
		mutationFn: () => issueGuestPassCode(),
		onSuccess: async (result) => {
			if (!result.ok) {
				close();
				onRefused(refusalSentence(result.reason));
				return;
			}
			setFailed(false);
			const url = `${window.location.origin}/pass/${encodeURIComponent(result.code)}`;
			const shownUntil = passDay(result.pass.expiresAt);
			setLink({ url, until: shownUntil });
			// Also on the clipboard where the browser allows it; the link stays shown either way.
			if (await copyText(url)) notify.done(PASSES.copied(shownUntil), { subject: `guest-pass:${result.pass.id}` });
			await onGiven(null);
		},
		onError: () => setFailed(true),
	});

	/** Sends the pass; a refusal closes the dialog and is said above the list. */
	const submit = form.handleSubmit(async (values) => {
		setFailed(false);
		try {
			const result = await emailGuestPass({ email: values.email, note: values.note || undefined });
			if (result.ok) {
				close();
				await onGiven(values.email);
				return;
			}
			if (result.reason === "invalid_input") {
				form.setError("email", { message: PASSES.emailInvalid });
				return;
			}
			close();
			onRefused(refusalSentence(result.reason));
		} catch {
			setFailed(true);
		}
	});

	const busy = form.formState.isSubmitting || issue.isPending;

	return (
		<Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
			<DialogContent className="sm:max-w-[560px]">
				<Form {...form}>
					<form
						noValidate
						onSubmit={(e) => {
							if (via === "email") {
								void submit(e);
								return;
							}
							e.preventDefault();
							if (!link) issue.mutate();
						}}
						className="space-y-4"
					>
						<DialogHeader>
							<DialogTitle>{PASSES.giveTitle}</DialogTitle>
							<DialogDescription>{PASSES.giveBody(link?.until ?? until)}</DialogDescription>
						</DialogHeader>
						{link ? (
							<div className="space-y-2">
								<div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
									<code className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text-primary">{link.url}</code>
									<CopyButton text={link.url} />
								</div>
								<p className="text-ui-sm text-text-tertiary">{PASSES.linkShown(link.until)}</p>
							</div>
						) : (
							<fieldset className="flex flex-col gap-2">
								<legend className="sr-only">{PASSES.viaLegend}</legend>
								<ViaChoice
									value="email"
									checked={via === "email"}
									disabled={busy}
									onSelect={() => setVia("email")}
									title={PASSES.emailIt}
									detail={PASSES.emailItDetail}
								>
									{via === "email" ? (
										<div className="mt-3 space-y-3">
											<FormField
												control={form.control}
												name="email"
												render={({ field }) => (
													<FormItem>
														<FormLabel>{PASSES.emailLabel}</FormLabel>
														<FormControl>
															<Input {...field} type="email" autoComplete="off" />
														</FormControl>
														<FormMessage />
													</FormItem>
												)}
											/>
											<FormField
												control={form.control}
												name="note"
												render={({ field }) => (
													<FormItem>
														<FormLabel>{PASSES.noteLabel}</FormLabel>
														<FormControl>
															<Textarea {...field} rows={2} placeholder={PASSES.notePlaceholder} />
														</FormControl>
														<FormMessage />
													</FormItem>
												)}
											/>
										</div>
									) : null}
								</ViaChoice>
								<ViaChoice
									value="link"
									checked={via === "link"}
									disabled={busy}
									onSelect={() => setVia("link")}
									title={PASSES.copyLink}
									detail={PASSES.copyLinkDetail}
								/>
							</fieldset>
						)}
						{failed ? (
							<Notice tone="problem" raised>
								{PASSES.failed}
							</Notice>
						) : null}
						<DialogFooter>
							{link ? (
								<Button type="button" onClick={close}>
									{PASSES.done}
								</Button>
							) : (
								<>
									<Button type="button" variant="ghost" onClick={close} disabled={busy}>
										{PASSES.giveCancel}
									</Button>
									<Button type="submit" pending={busy}>
										{via === "email" ? PASSES.emailSend : PASSES.createLink}
									</Button>
								</>
							)}
						</DialogFooter>
					</form>
				</Form>
			</DialogContent>
		</Dialog>
	);
}

/** One way to give the pass: a radio, its title and line, and — when chosen — its fields under it. */
function ViaChoice({
	value,
	checked,
	disabled,
	onSelect,
	title,
	detail,
	children,
}: {
	value: Via;
	checked: boolean;
	disabled: boolean;
	onSelect: () => void;
	title: string;
	detail: string;
	children?: ReactNode;
}) {
	return (
		<div className={cn("rounded-md border border-border px-3 py-2.5", checked && "border-border-strong")}>
			<label className={cn("flex items-start gap-3", disabled ? "cursor-not-allowed" : "cursor-pointer")}>
				<input
					type="radio"
					name="give-pass-via"
					value={value}
					checked={checked}
					disabled={disabled}
					onChange={onSelect}
					className="mt-0.5"
				/>
				<span className="flex min-w-0 flex-col">
					<span className="text-ui-md font-medium text-text-primary">{title}</span>
					<span className="text-ui-sm text-text-tertiary">{detail}</span>
				</span>
			</label>
			{children}
		</div>
	);
}
