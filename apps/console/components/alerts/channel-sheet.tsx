"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The guided "add channel" flow — a right-side Sheet as one vertical form (no stepper):
// Transport selector → Separator → Configure. "Add channel" calls addChannel, which
// verifies the endpoint and only persists the channel if it works (a channel never exists
// unverified). Editing an existing channel stays inline.
//
// #6125: the write goes through `useActionMutation` (pending state, one toast for a refusal,
// invalidation of every alert key); a destination that does not verify is rendered inline. The
// sheet tracks whether the form is dirty: closing it with something typed asks before discarding.
// When "Add channel" cannot be pressed, the reason is named ON the button (aria-describedby) and
// beside it, not only mid-sheet (F056).

import { zodResolver } from "@hookform/resolvers/zod";
import { AlertCircle, ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useChannelFormMessages } from "@/components/alerts/alerts-labels";
import { useForm, useWatch } from "react-hook-form";
import { addChannel } from "@/app/server/actions/alerts";
import {
	type ChannelFormValues,
	channelCreateSchema,
	channelFieldOf,
	NEW_CHANNEL_FORM,
	toChannelInput,
} from "@/components/alerts/channel-form";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { DiscardPrompt, useUnsavedGuard } from "@/components/confirm/use-unsaved-guard";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { alertsKeys } from "@/lib/query/use-alerts-query";
import {
	CHANNEL_TYPE_META,
	CHANNEL_TYPE_ORDER,
} from "@/components/alerts/channel-meta";
import { FieldHelp } from "@/components/alerts/field-help";
import { RecipientsEditor } from "@/components/alerts/recipients-editor";
import type { AlertChannelType } from "@/lib/db/schema/enums";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { Separator } from "@repo/ui/separator";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
} from "@repo/ui/sheet";
import { cn } from "@repo/ui/utils";

// Where to get the credential, per transport.
/** Where to find a transport's destination, in the interface language (`alerts.sheetHelp`). */
function TransportHelp({ type }: { type: AlertChannelType }) {
	const t = useTranslations("alerts.sheetHelp");
	return t.rich(type, {
		ui: (chunks) => <span className="text-foreground">{chunks}</span>,
		code: (chunks) => <code className="font-mono text-ui-xs">{chunks}</code>,
		em: (chunks) => <em>{chunks}</em>,
		link: (chunks) => (
			<a
				href="https://api.slack.com/messaging/webhooks"
				target="_blank"
				rel="noreferrer"
				className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:text-foreground"
			>
				{chunks} <ExternalLink className="size-3" />
			</a>
		),
	});
}

interface ChannelSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Whether secret-bearing transports can be stored (ALETHIA_CRED_ENCRYPTION_KEY is set). */
	encryptionConfigured: boolean;
}

/** The fields the sheet renders from. */
const WATCHED = ["type", "recipients"] as const;

/** The fields a server message can be placed under; `type` is the picker, so its message goes below. */
const CHANNEL_FIELDS = ["name", "recipients", "url", "signingSecret", "routingKey"] as const;

/** Guided, single-form create flow for an alert channel. */
export function ChannelSheet({
	open,
	onOpenChange,
	encryptionConfigured,
}: ChannelSheetProps) {
	const t = useTranslations("alerts.sheet");
	const tc = useTranslations("alerts.channels");
	const tt = useTranslations("alerts.types");
	const formMessages = useChannelFormMessages();
	const createSchema = useMemo(() => channelCreateSchema(formMessages), [formMessages]);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const wasOpen = useRef(false);
	const blockedReasonId = useId();

	const form = useForm<ChannelFormValues>({
		resolver: zodResolver(createSchema),
		defaultValues: NEW_CHANNEL_FORM,
		mode: "onChange",
	});
	const [channelType, recipients] = useWatch({ control: form.control, name: WATCHED });
	const meta = CHANNEL_TYPE_META[channelType];
	const isSecret = meta.credential !== "email";
	const needsKey = isSecret && !encryptionConfigured;

	useEffect(() => {
		if (open && !wasOpen.current) {
			setSubmitError(null);
			form.reset(NEW_CHANNEL_FORM);
		}
		wasOpen.current = open;
	}, [open, form]);

	const pickTransport = (type: AlertChannelType) => {
		form.reset({ ...NEW_CHANNEL_FORM, type, name: CHANNEL_TYPE_META[type].name });
		setSubmitError(null);
	};

	const mutation = useActionMutation(addChannel, {
		invalidates: alertsKeys(),
		successMessage: (outcome) => (outcome.added ? t("added") : ""),
		onSuccess: (outcome) => {
			if (outcome.added) onOpenChange(false);
			else setSubmitError(outcome.error);
		},
		// The server's validation lands on the field it is about; the rest under the form.
		form: {
			instance: form,
			fields: CHANNEL_FIELDS,
			keys: (path) => channelFieldOf(path) ?? undefined,
		},
	});
	// A failed verification (`submitError`) or a server message about no field (the root error).
	const shownError = submitError ?? form.formState.errors.root?.server?.message ?? null;
	const saving = mutation.isPending;
	// The guard reads `isDirty` during render: react-hook-form tracks it only for a formState field
	// read there.
	const unsaved = useUnsavedGuard(form);

	// Closing with something typed asks first; closing a pristine sheet just closes it. Nothing
	// closes it while the verification is in flight — its answer is about to land here.
	const requestOpenChange = (next: boolean) => {
		if (next) return onOpenChange(true);
		if (saving) return;
		unsaved.guard(() => onOpenChange(false));
	};

	const create = form.handleSubmit((values) => {
		setSubmitError(null);
		mutation.submit(toChannelInput(values, true));
	});

	return (
		<>
		<Sheet open={open} onOpenChange={requestOpenChange}>
			<SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
				<SheetHeader className="gap-3 border-b border-border/60 p-5">
					<div className="flex items-center gap-3">
						<span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/30">
							<ChannelIcon type={channelType} active size={22} />
						</span>
						<div>
							<SheetTitle className="font-display text-base">
								{t("title")}
							</SheetTitle>
							<SheetDescription className="text-xs">
								{t("description")}
							</SheetDescription>
						</div>
					</div>
				</SheetHeader>

				<div className="flex-1 space-y-5 overflow-y-auto p-5">
					{/* transport */}
					<div className="space-y-2">
						<Label>{tc("transport")}</Label>
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
							{CHANNEL_TYPE_ORDER.map((type) => {
								const m = CHANNEL_TYPE_META[type];
								const on = channelType === type;
								return (
									<button
										key={type}
										type="button"
										onClick={() => pickTransport(type)}
										className={cn(
											"flex items-center gap-2.5 rounded-lg border p-3 text-left transition-colors",
											on
												? "border-foreground/40 bg-muted"
												: "border-border/60 bg-background hover:bg-muted/40",
										)}
									>
										<ChannelIcon type={type} active={on} size={18} />
										<span className="min-w-0">
											<span className="block truncate font-medium text-ui-md">
												{m.name}
											</span>
											<span className="block truncate font-mono text-ui-2xs text-muted-foreground">
												{tt(`${type}.transport`)}
											</span>
										</span>
									</button>
								);
							})}
						</div>
					</div>

					<Separator />

					{/* configure */}
					<div className="space-y-4">
						<div className="space-y-2">
							<Label htmlFor="ch-name">{t("name")}</Label>
							<Input id="ch-name" {...form.register("name")} />
							{form.formState.errors.name && (
								<p className="text-destructive text-xs">
									{form.formState.errors.name.message}
								</p>
							)}
						</div>

						{meta.credential === "email" && (
							<div className="space-y-2">
								<div className="flex items-center gap-1.5">
									<Label>{tc("recipients")}</Label>
									<FieldHelp title={tc("recipients")}>
										<TransportHelp type="email" />
									</FieldHelp>
								</div>
								<RecipientsEditor
									recipients={recipients}
									editable
									onChange={(r) =>
										form.setValue("recipients", r, { shouldValidate: true })
									}
								/>
								{form.formState.errors.recipients && (
									<p className="text-destructive text-xs">
										{form.formState.errors.recipients.message}
									</p>
								)}
							</div>
						)}

						{meta.credential === "url" && (
							<>
								<div className="space-y-2">
									<div className="flex items-center gap-1.5">
										<Label htmlFor="ch-url">
											{channelType === "webhook"
												? tc("payloadUrl")
												: tc("webhookUrl", { name: meta.name })}
										</Label>
										<FieldHelp title={t("whereToFind")}>
											<TransportHelp type={channelType} />
										</FieldHelp>
									</div>
									<Input
										id="ch-url"
										placeholder={tt(`${channelType}.placeholder`)}
										className="font-mono text-xs"
										{...form.register("url")}
									/>
									{form.formState.errors.url && (
										<p className="text-destructive text-xs">
											{form.formState.errors.url.message}
										</p>
									)}
								</div>
								{channelType === "webhook" && (
									<div className="space-y-2">
										<div className="flex items-center gap-1.5">
											<Label htmlFor="ch-secret">
												{tc("signingSecret")}{" "}
												<span className="font-mono text-ui-3xs uppercase text-muted-foreground">
													{t("optional")}
												</span>
											</Label>
											<FieldHelp title={tc("signingSecret")}>
												{tc.rich("signingSecretHelp", {
													code: (chunks) => <code className="font-mono">{chunks}</code>,
												})}
											</FieldHelp>
										</div>
										<Input
											id="ch-secret"
											placeholder={t("signingSecretPlaceholder")}
											className="font-mono text-xs"
											{...form.register("signingSecret")}
										/>
									</div>
								)}
							</>
						)}

						{meta.credential === "routingKey" && (
							<div className="space-y-2">
								<div className="flex items-center gap-1.5">
									<Label htmlFor="ch-rk">{tc("routingKey")}</Label>
									<FieldHelp title={t("routingKeyHelp")}>
										<TransportHelp type={channelType} />
									</FieldHelp>
								</div>
								<Input
									id="ch-rk"
									placeholder={tt(`${channelType}.placeholder`)}
									className="font-mono text-xs"
									{...form.register("routingKey")}
								/>
								{form.formState.errors.routingKey && (
									<p className="text-destructive text-xs">
										{form.formState.errors.routingKey.message}
									</p>
								)}
							</div>
						)}

						{needsKey && (
							<InfoNote>
								{tc.rich("needsKey", {
									code: (chunks) => <code className="font-mono text-foreground">{chunks}</code>,
								})}
							</InfoNote>
						)}

						{shownError ? (
							<div className="flex items-start gap-2.5 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-destructive text-xs">
								<AlertCircle className="mt-px size-4 shrink-0" />
								<p className="leading-relaxed">{shownError}</p>
							</div>
						) : (
							<p className="text-muted-foreground text-ui-xs">
								{t("verifyNote")}
							</p>
						)}
					</div>
				</div>

				<SheetFooter className="flex-row items-center justify-between gap-3 border-t border-border/60 p-4">
					<Button
						variant="ghost"
						size="sm"
						onClick={() => requestOpenChange(false)}
						disabled={saving}
					>
						{t("cancel")}
					</Button>
					<div className="flex min-w-0 items-center gap-3">
						{needsKey && (
							<p id={blockedReasonId} className="text-right text-muted-foreground text-ui-xs">
								{t("needsKeyShort")}
							</p>
						)}
						<Button
							size="sm"
							onClick={create}
							disabled={saving || needsKey}
							aria-describedby={needsKey ? blockedReasonId : undefined}
						>
							{saving ? t("verifying") : tc("add")}
						</Button>
					</div>
				</SheetFooter>
			</SheetContent>
		</Sheet>
		<DiscardPrompt
			{...unsaved.prompt}
			title={t("discardTitle")}
			description={t("discardDescription")}
			confirmLabel={tc("discard")}
		/>
		</>
	);
}

function InfoNote({ children }: { children: ReactNode }) {
	return (
		<div className="flex items-start gap-2.5 rounded-md border border-border/40 bg-muted/20 p-3 text-ui-xs text-muted-foreground">
			<AlertCircle className="mt-0.5 size-3.5 shrink-0" />
			<p className="leading-relaxed">{children}</p>
		</div>
	);
}
