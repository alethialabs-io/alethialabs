"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings → Billing → "Guest passes" (#8004, gift-design SPEC §3.1), for members with the billing
// permission. One row per pass this month — the passes already given, then one row for each still to
// give — so the list IS the count: no pill, no "2 of 3". It is bounded by the plan's monthly
// allowance (3 on Pro, 10 on Enterprise), which is why it does not page
// (`list-standard/guest-passes.json`).
//
// THE CODE IS SHOWN ONCE. "Copy link" issues a pass and puts its link on the clipboard; the server
// keeps only a hash, so a link that could not be copied is shown in a dialog to copy by hand rather
// than lost. "Email it" issues and sends in one server step (`emailGuestPass`), so the code never
// reaches the browser at all. A pass already given can be cancelled, which gives the allowance back.

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import { z } from "zod";
import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { copyText } from "@repo/ui/copy-text";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { Textarea } from "@repo/ui/textarea";
import { issueGuestPassCode, revokeGuestPassCode } from "@/app/server/actions/gifts";
import { emailGuestPass } from "@/app/server/actions/guest-pass-email";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { DataTable } from "@/components/data-table";
import { SettingsSection } from "@/components/settings/settings-ui";
import { orpc } from "@/lib/rpc/client";
import { PASSES, passDay, passRows, type PassRow, refusalSentence } from "./guest-passes-model";

/** The StatusBadge for a row. */
function RowStatus({ row }: { row: PassRow }) {
	switch (row.kind) {
		case "unused":
			return <StatusBadge status="unused" tier="idle" label={PASSES.unused} />;
		case "sent":
			return <StatusBadge status="sent" tier="pending" label={PASSES.sent} />;
		case "redeemed":
			return <StatusBadge status="redeemed" tier="active" label={PASSES.redeemed} />;
		case "expired":
			return <StatusBadge status="expired" tier="disabled" label={PASSES.expired} />;
	}
}

/**
 * The guest-pass section, or its empty state for an organization that does not pay. `onUpgrade` opens the plan sheet from the empty state; null while a gift or pass holds the plan,
 * because checkout cannot start a subscription under one (see gift-plan.tsx).
 */
export function GuestPassesSection({ pastDue, onUpgrade }: { pastDue: boolean; onUpgrade: (() => void) | null }) {
	const queryClient = useQueryClient();
	const allowance = useQuery(orpc.gifts.passAllowance.queryOptions());
	const passes = useQuery(orpc.gifts.passes.queryOptions({ input: { limit: 50 } }));
	const [refusal, setRefusal] = useState<string | null>(null);
	const [manualLink, setManualLink] = useState<{ url: string; until: string } | null>(null);
	const [emailing, setEmailing] = useState(false);
	const [cancelling, setCancelling] = useState<string | null>(null);
	const [issuingRow, setIssuingRow] = useState<string | null>(null);

	/** Re-reads the allowance and the list after a pass was given or cancelled. */
	const refresh = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.gifts.passAllowance.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.gifts.passes.key() }),
		]);

	const issue = useMutation({
		mutationFn: () => issueGuestPassCode(),
		onSuccess: async (result) => {
			if (!result.ok) {
				setRefusal(refusalSentence(result.reason));
				return;
			}
			setRefusal(null);
			const url = `${window.location.origin}/pass/${encodeURIComponent(result.code)}`;
			const until = passDay(result.pass.expiresAt);
			// The link went to the clipboard, out of sight (SPEC §2 row 3).
			if (await copyText(url)) notify.done(PASSES.copied(until), { subject: `guest-pass:${result.code}` });
			else setManualLink({ url, until });
			await refresh();
		},
		onError: () => setRefusal(PASSES.failed),
		onSettled: () => setIssuingRow(null),
	});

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
	if (!paying) {
		return (
			<SettingsSection title={PASSES.title}>
				<EmptyState
					className="rounded-lg border border-border"
					title={PASSES.emptyTitle}
					description={PASSES.emptyBody}
					action={
						onUpgrade ? (
							<Button size="sm" onClick={onUpgrade}>
								{PASSES.upgrade}
							</Button>
						) : undefined
					}
				/>
			</SettingsSection>
		);
	}

	const rows = passRows(a, passes.data.passes, pastDue);
	const paused = pastDue ? PASSES.paused : null;
	const allGiven = rows.every((r) => r.kind !== "unused");
	const columns: ColumnDef<PassRow>[] = [
		{
			id: "pass",
			header: PASSES.colPass,
			enableSorting: false,
			cell: ({ row }) => <span className="font-mono text-ui-xs text-text-tertiary">{PASSES.passLabel(row.original.n)}</span>,
		},
		{ id: "status", header: PASSES.colStatus, enableSorting: false, cell: ({ row }) => <RowStatus row={row.original} /> },
		{
			id: "detail",
			header: PASSES.colDetail,
			enableSorting: false,
			cell: ({ row }) => <span className="text-ui-sm text-text-secondary">{row.original.detail ?? "—"}</span>,
		},
		{
			id: "actions",
			header: PASSES.colActions,
			enableSorting: false,
			cell: ({ row }) => {
				const r = row.original;
				if (r.kind === "unused") {
					return (
						<span className="inline-flex gap-2">
							<DisabledReason reason={paused}>
								<Button
									size="sm"
									variant="outline"
									disabled={paused !== null || issue.isPending}
									pending={issuingRow === r.id}
									onClick={() => {
										setIssuingRow(r.id);
										issue.mutate();
									}}
								>
									{PASSES.copyLink}
								</Button>
							</DisabledReason>
							<DisabledReason reason={paused}>
								<Button size="sm" variant="ghost" disabled={paused !== null} onClick={() => setEmailing(true)}>
									{PASSES.emailIt}
								</Button>
							</DisabledReason>
						</span>
					);
				}
				if (r.kind !== "sent") return null;
				const passId = r.passId;
				return (
					<DisabledReason reason={paused}>
						<Button
							size="sm"
							variant="ghost"
							aria-label={PASSES.cancelRowLabel(r.n)}
							disabled={paused !== null}
							onClick={() => setCancelling(passId)}
						>
							{PASSES.cancel}
						</Button>
					</DisabledReason>
				);
			},
		},
	];

	return (
		<SettingsSection title={PASSES.title}>
			<p className="mb-3 max-w-prose text-ui-md text-text-tertiary">{PASSES.description}</p>
			{refusal ? (
				<Alert role="alert" className="mb-3">
					<AlertDescription>{refusal}</AlertDescription>
				</Alert>
			) : null}
			<DataTable columns={columns} data={rows} />
			<p className="mt-2 text-ui-sm text-text-tertiary">{allGiven ? PASSES.allGiven(a.month) : PASSES.newPasses(a.month)}</p>

			<EmailPassDialog
				open={emailing}
				onOpenChange={setEmailing}
				onSent={async (email) => {
					setRefusal(null);
					notify.done(PASSES.emailSent(email), { subject: `guest-pass:${email}` });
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
					// No toast: the confirmation closes onto the row, which shows the pass cancelled (row 1).
					return true;
				}}
			/>
			<Dialog open={manualLink !== null} onOpenChange={(open) => (open ? null : setManualLink(null))}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{PASSES.manualTitle}</DialogTitle>
						<DialogDescription>{manualLink ? PASSES.manualBody(manualLink.until) : null}</DialogDescription>
					</DialogHeader>
					{manualLink ? (
						<div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
							<code className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text-primary">{manualLink.url}</code>
							<CopyButton text={manualLink.url} />
						</div>
					) : null}
				</DialogContent>
			</Dialog>
		</SettingsSection>
	);
}

const emailSchema = z.object({
	email: z.email(PASSES.emailInvalid),
	note: z.string().trim().max(500, PASSES.noteTooLong),
});

type EmailValues = z.infer<typeof emailSchema>;

interface EmailPassDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSent: (email: string) => Promise<void>;
	onRefused: (sentence: string) => void;
}

/** "Email a guest pass": an address and an optional note; the server issues and sends in one step. */
function EmailPassDialog({ open, onOpenChange, onSent, onRefused }: EmailPassDialogProps) {
	const form = useForm<EmailValues>({ resolver: zodResolver(emailSchema), defaultValues: { email: "", note: "" } });
	const [failed, setFailed] = useState(false);

	/** Sends the pass; a refusal closes the dialog and is said above the list. */
	const submit = form.handleSubmit(async (values) => {
		setFailed(false);
		try {
			const result = await emailGuestPass({ email: values.email, note: values.note || undefined });
			if (result.ok) {
				form.reset();
				onOpenChange(false);
				await onSent(values.email);
				return;
			}
			if (result.reason === "invalid_input") {
				form.setError("email", { message: PASSES.emailInvalid });
				return;
			}
			onOpenChange(false);
			onRefused(refusalSentence(result.reason));
		} catch {
			setFailed(true);
		}
	});

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<Form {...form}>
					<form noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
						<DialogHeader>
							<DialogTitle>{PASSES.emailTitle}</DialogTitle>
							<DialogDescription>{PASSES.emailBody}</DialogDescription>
						</DialogHeader>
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
										<Textarea {...field} rows={3} placeholder={PASSES.notePlaceholder} />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						{failed ? (
							<Alert role="alert">
								<AlertDescription>{PASSES.failed}</AlertDescription>
							</Alert>
						) : null}
						<DialogFooter>
							<Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={form.formState.isSubmitting}>
								{PASSES.emailCancel}
							</Button>
							<Button type="submit" pending={form.formState.isSubmitting}>
								{PASSES.emailSend}
							</Button>
						</DialogFooter>
					</form>
				</Form>
			</DialogContent>
		</Dialog>
	);
}
