"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The in-app Talk to sales sheet (#8255, artboards b1 and b2 of the 2026-11-30 sign-off). It replaces
// the link out to the marketing site's /contact/sales: a signed-in person already has a verified
// address, so the request needs no confirmation email and goes straight to the staff queue
// (app/server/actions/enterprise.ts `sendContactSalesRequest`).
//
// THE FORM IS THE SERVER'S SCHEMA. It validates with `contactSalesInput` (lib/enterprise-plan/
// contact-sales.ts), the schema the action parses with, so the sheet cannot accept what the server
// refuses. Name and company are filled from the account and the organization. The reply address is
// the account's verified email, shown read-only: the action reads it from the account, never from the
// form, so there is nothing to type.

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleCheck, Mail, X } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { z } from "zod";
import { sendContactSalesRequest } from "@/app/server/actions/enterprise";
import {
	COMPANY_SIZE_LABEL,
	contactSalesInput,
	ENTERPRISE_COMPANY_SIZES,
	ENTERPRISE_NEED_MAX,
} from "@/lib/enterprise-plan/contact-sales";
import { orpc } from "@/lib/rpc/client";
import type { EnterpriseView } from "@/lib/rpc/procedures/billing";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { RegionError } from "@repo/ui/region-error";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@repo/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@repo/ui/sheet";
import { Skeleton } from "@repo/ui/skeleton";
import { Textarea } from "@repo/ui/textarea";
import { ENTERPRISE } from "./enterprise-copy";

/** What the form holds: the action's input before trimming. */
type ContactSalesForm = z.input<typeof contactSalesInput>;

/**
 * The form's values, prefilled from the account and the organization. The company size is left
 * unchosen: a guessed band would reach the sales queue as if the person had picked it.
 */
function prefill(view: EnterpriseView | undefined, need = ""): Partial<ContactSalesForm> {
	return {
		name: view?.requester.name ?? "",
		company: view?.orgName ?? "",
		need,
	};
}

/** The refusal a send came back with, as a sentence; null while there is none. */
type SendError = keyof typeof ENTERPRISE.refusal | null;

/** The sheet's header: title, one line, and who it is for. */
function Header({ titleId, orgName, onClose }: { titleId: string; orgName: string | null; onClose: () => void }) {
	return (
		<div className="flex items-start justify-between gap-3 border-b border-border px-[22px] py-5">
			<div className="flex flex-col gap-2">
				<SheetTitle id={titleId} className="font-display text-ui-xl font-semibold text-text-primary">
					{ENTERPRISE.sheetTitle}
				</SheetTitle>
				<SheetDescription className="text-ui-sm text-text-secondary">{ENTERPRISE.sheetBody}</SheetDescription>
				{orgName ? (
					<span className="inline-flex w-fit items-center gap-1.5 rounded-sm border border-border px-2 py-0.5 text-ui-sm text-text-primary">
						<span className="vx-label text-text-tertiary">{ENTERPRISE.sheetFor}</span>
						{orgName}
					</span>
				) : null}
			</div>
			<CloseButton onClose={onClose} />
		</div>
	);
}

/** The sheet's close control. */
function CloseButton({ onClose }: { onClose: () => void }) {
	return (
		<Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
			<X aria-hidden />
		</Button>
	);
}

/** b2: the request is in; where the reply goes, and what happens next. */
function SentState({ titleId, email, orgName, onDone }: { titleId: string; email: string; orgName: string | null; onDone: () => void }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-state="sent">
			<div className="flex justify-end px-[22px] pt-4">
				<CloseButton onClose={onDone} />
			</div>
			<div className="flex flex-1 flex-col gap-4 overflow-y-auto px-[22px] pb-6">
				<CircleCheck className="size-7 text-text-primary" aria-hidden />
				<SheetTitle id={titleId} className="font-display text-ui-xl font-semibold text-text-primary">
					{ENTERPRISE.sentTitle}
				</SheetTitle>
				<SheetDescription className="text-ui-md text-text-secondary">{ENTERPRISE.sentBody(email)}</SheetDescription>
				<ol className="flex flex-col gap-3 border-t border-border pt-4">
					{ENTERPRISE.sentSteps(orgName).map((step, i) => (
						<li key={step} className="flex gap-3 text-ui-md text-text-secondary">
							<span className="grid size-5 shrink-0 place-items-center rounded-full border border-border-strong font-mono text-ui-2xs text-text-primary">
								{i + 1}
							</span>
							{step}
						</li>
					))}
				</ol>
			</div>
			<div className="flex justify-end border-t border-border px-[22px] py-4">
				<Button type="button" size="sm" onClick={onDone}>
					{ENTERPRISE.done}
				</Button>
			</div>
		</div>
	);
}

/** b1: the form. */
function RequestForm({
	titleId,
	view,
	startingNeed,
	onCancel,
	onSent,
}: {
	titleId: string;
	view: EnterpriseView;
	startingNeed?: string;
	onCancel: () => void;
	onSent: (replyTo: string) => void;
}) {
	const form = useForm<ContactSalesForm>({ resolver: zodResolver(contactSalesInput), defaultValues: prefill(view, startingNeed) });
	const need = useWatch({ control: form.control, name: "need" }) ?? "";
	const [sendError, setSendError] = useState<SendError>(null);
	const verified = view.requester.emailVerified;

	const send = useMutation({
		mutationFn: (values: ContactSalesForm) => sendContactSalesRequest(values),
		onSuccess: (result) => {
			if (result.ok) {
				onSent(result.replyTo);
				return;
			}
			if (result.reason === "invalid_input") {
				for (const issue of result.issues ?? []) {
					if (issue.field === "name" || issue.field === "company" || issue.field === "companySize" || issue.field === "need") {
						form.setError(issue.field, { message: issue.message });
					}
				}
			}
			setSendError(result.reason);
		},
		onError: () => setSendError("failed"),
	});

	const onSubmit = form.handleSubmit((values) => {
		setSendError(null);
		if (!send.isPending) send.mutate(values);
	});

	return (
		<Form {...form}>
			<form onSubmit={onSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
				<Header titleId={titleId} orgName={view.orgName} onClose={onCancel} />
				<div className="flex flex-1 flex-col gap-4 overflow-y-auto px-[22px] py-[18px]">
					<FormField
						control={form.control}
						name="name"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{ENTERPRISE.nameLabel}</FormLabel>
								<FormControl>
									<Input autoComplete="name" {...field} />
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
					<FormField
						control={form.control}
						name="company"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{ENTERPRISE.companyLabel}</FormLabel>
								<FormControl>
									<Input autoComplete="organization" {...field} />
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
					<FormField
						control={form.control}
						name="companySize"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{ENTERPRISE.sizeLabel}</FormLabel>
								<Select value={field.value ?? ""} onValueChange={field.onChange}>
									<FormControl>
										<SelectTrigger aria-label={ENTERPRISE.sizeLabel} className="h-9 w-full">
											<SelectValue placeholder={ENTERPRISE.sizePlaceholder} />
										</SelectTrigger>
									</FormControl>
									<SelectContent>
										{ENTERPRISE_COMPANY_SIZES.map((size) => (
											<SelectItem key={size} value={size}>
												{COMPANY_SIZE_LABEL[size]}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<FormMessage />
							</FormItem>
						)}
					/>
					<FormField
						control={form.control}
						name="need"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{ENTERPRISE.needLabel}</FormLabel>
								<FormControl>
									<Textarea rows={5} placeholder={ENTERPRISE.needPlaceholder} maxLength={ENTERPRISE_NEED_MAX} {...field} />
								</FormControl>
								<div className="flex items-start justify-between gap-3">
									<FormMessage />
									<span className="ml-auto font-mono text-ui-2xs text-text-tertiary" aria-live="off">
										{need.length} / {ENTERPRISE_NEED_MAX}
									</span>
								</div>
							</FormItem>
						)}
					/>
					<ReplyLine>
						{verified ? ENTERPRISE.replyLine(view.requester.email) : ENTERPRISE.unverified(view.requester.email)}
					</ReplyLine>
					{sendError ? (
						<p role="alert" className="text-ui-sm text-destructive">
							{ENTERPRISE.refusal[sendError]}
						</p>
					) : null}
				</div>
				<div className="flex justify-end gap-2 border-t border-border px-[22px] py-4">
					<Button type="button" variant="ghost" size="sm" onClick={onCancel}>
						{ENTERPRISE.cancel}
					</Button>
					<Button type="submit" size="sm" pending={send.isPending} disabled={!verified}>
						{send.isPending ? ENTERPRISE.sending : ENTERPRISE.send}
					</Button>
				</div>
			</form>
		</Form>
	);
}

/** The read-only reply address, on the page's own background (not an input: there is nothing to type). */
function ReplyLine({ children }: { children: ReactNode }) {
	return (
		<div className="flex gap-2.5 rounded-md border border-border bg-surface-sunken px-3 py-2.5 text-ui-sm text-text-secondary" data-testid="talk-to-sales-reply">
			<Mail className="mt-0.5 size-4 shrink-0 text-text-primary" aria-hidden />
			<span>{children}</span>
		</div>
	);
}

/** The Talk to sales sheet: the form (b1), then the sent state (b2). */
export function TalkToSalesSheet({
	open,
	onOpenChange,
	need,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The request's starting text, when the surface that opens it knows what is asked about; editable. */
	need?: string;
}) {
	const view = useQuery({ ...orpc.billing.enterprise.queryOptions(), enabled: open });
	const [sentTo, setSentTo] = useState<string | null>(null);
	// Every state draws its own visible title under this id, so the dialog is named by what it shows.
	const titleId = useId();
	// A fresh form each time the sheet opens: the sent state is dropped as the sheet reopens, adjusted
	// during render (not in an effect) so the old "Request sent" never paints first.
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) setSentTo(null);
	}
	/** Closes the sheet. */
	const close = () => onOpenChange(false);

	let body: ReactNode;
	if (sentTo !== null) {
		body = <SentState titleId={titleId} email={sentTo} orgName={view.data?.orgName ?? null} onDone={close} />;
	} else if (view.data !== undefined) {
		body = <RequestForm titleId={titleId} view={view.data} startingNeed={need} onCancel={close} onSent={setSentTo} />;
	} else if (view.isError) {
		body = (
			<>
				<Header titleId={titleId} orgName={null} onClose={close} />
				<div className="px-[22px] py-[18px]">
					<RegionError title={ENTERPRISE.loadFailed} description={ENTERPRISE.loadFailedBody} onRetry={() => void view.refetch()} />
				</div>
			</>
		);
	} else {
		body = (
			<>
				<Header titleId={titleId} orgName={null} onClose={close} />
				<div className="flex flex-col gap-4 px-[22px] py-[18px]" aria-busy="true">
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-32 w-full" />
				</div>
			</>
		);
	}

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent
				side="right"
				showCloseButton={false}
				aria-labelledby={titleId}
				className="w-[min(480px,92vw)] gap-0 p-0 sm:max-w-none"
			>
				{body}
			</SheetContent>
		</Sheet>
	);
}

/** A button that opens the Talk to sales sheet in place. */
export function TalkToSalesButton({
	children = ENTERPRISE.talkToSales,
	variant = "outline",
	size = "sm",
	className,
	need,
}: {
	children?: ReactNode;
	variant?: "default" | "outline" | "ghost" | "link";
	size?: "sm" | "default";
	className?: string;
	/** The request's starting text (the person can change it before sending). */
	need?: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button type="button" variant={variant} size={size} className={className} onClick={() => setOpen(true)}>
				{children}
			</Button>
			{/* Mounted only once asked for: a button in a panel that never opens it reads nothing. */}
			{open ? <TalkToSalesSheet open={open} onOpenChange={setOpen} need={need} /> : null}
		</>
	);
}
