"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The add and edit sheet of an audit-stream destination (EDN-E8-UI, #8655), as the signed-off design
// draws it: on add, the kind first, then that kind's fields in the same sheet; on edit, the kind is
// fixed ("a different kind is a new destination") and the current state and last error head the
// sheet, so "Fix settings" lands on the reason.
//
// SECRETS ARE WRITE-ONLY. A password field on add; on edit a "stored, never shown again" line with
// "Replace". The webhook's "Generate" fills 32 random bytes from the browser (#8655 Q5) — the value
// lives only in this form until the save seals it, and pasting your own stays allowed. An S3
// destination has no secret at all: the sheet shows the IAM identity provider and the trust policy
// with this organization's subject instead (`bootstrap.s3Trust`, Q2).
//
// Every destination starts when it is saved (#8655 Q1: no "Start from" at beta). A save is the
// server action over the one write path; its refusals (an address that resolves privately, the
// limit, the plan, an instance with no OIDC issuer) arrive verbatim in the form's root error.

import { zodResolver } from "@hookform/resolvers/zod";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@repo/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@repo/ui/sheet";
import { cn } from "@repo/ui/utils";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type UseFormReturn, useForm, useWatch } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import { createAuditStreamDestination, updateAuditStreamDestination } from "@/app/server/actions/audit-stream";
import { DiscardPrompt, useUnsavedGuard } from "@/components/confirm/use-unsaved-guard";
import { FormRootError } from "@/components/forms/form-root-error";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import { orpc } from "@/lib/rpc/client";
import type { AuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import { AUDIT_STREAM_DATADOG_SITES } from "@/lib/validations/audit-stream-config";
import {
	type AuditStreamKind,
	badgeOf,
	datadogNotice,
	datadogNoticeTitle,
	generateSigningSecret,
	KIND_ORDER,
	KIND_TITLE,
	kindBlurb,
	secretNoun,
	VERIFY_SIGNATURE_DOCS,
} from "./audit-stream-copy";
import {
	blankDestination,
	configOf,
	DESTINATION_FIELDS,
	type DestinationFormValues,
	destinationFormSchemaIn,
	destinationValues,
	secretOf,
} from "./destination-form";
import { S3TrustPanel } from "./s3-trust-panel";

/** The Datadog sites, labelled as Datadog's own site picker names them. */
const DATADOG_SITE_LABEL: Record<(typeof AUDIT_STREAM_DATADOG_SITES)[number], string> = {
	"datadoghq.com": "datadoghq.com (US1)",
	"us3.datadoghq.com": "us3.datadoghq.com (US3)",
	"us5.datadoghq.com": "us5.datadoghq.com (US5)",
	"datadoghq.eu": "datadoghq.eu (EU1)",
	"ap1.datadoghq.com": "ap1.datadoghq.com (AP1)",
};

/** A server validation key (`config.url`, `config.role_arn`) as the form field it is about. */
function serverKey(key: string): (typeof DESTINATION_FIELDS)[number] | undefined {
	if (key === "config.role_arn") return "roleArn";
	const field = key.startsWith("config.") ? key.slice("config.".length).split(".")[0] : key;
	return DESTINATION_FIELDS.find((f) => f === field);
}

/** The props of {@link DestinationSheet}. */
export interface DestinationSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The destination being edited or viewed, or null to add one. */
	destination: AuditStreamDestinationView | null;
	bootstrap: AuditStreamBootstrap;
	/** Shown, not editable: the plan no longer includes streaming ("View settings"). */
	readOnly: boolean;
}

/** The add / edit / view sheet of one destination. */
export function DestinationSheet({ open, onOpenChange, destination, bootstrap, readOnly }: DestinationSheetProps) {
	const isEdit = destination !== null;
	const [generated, setGenerated] = useState(false);
	const [revealed, setRevealed] = useState(false);
	const t = useTranslations("access.audit.sheet");
	const locale = useLocale();
	const schema = useMemo(() => destinationFormSchemaIn(locale), [locale]);

	const form = useForm<DestinationFormValues>({
		resolver: zodResolver(schema),
		defaultValues: blankDestination(),
		mode: "onSubmit",
	});

	// Reset to the destination (or a blank form) each time the sheet opens.
	const wasOpen = useRef(false);
	useEffect(() => {
		if (open && !wasOpen.current) {
			form.reset(destination ? destinationValues(destination) : blankDestination());
			setGenerated(false);
			setRevealed(false);
		}
		wasOpen.current = open;
	}, [open, destination, form]);

	const kind = useWatch({ control: form.control, name: "kind" });

	/** The create or the update the values describe. */
	function saveDestination(v: DestinationFormValues): Promise<ActionResult<AuditStreamDestinationView>> {
		if (!destination) {
			return createAuditStreamDestination({ name: v.name.trim(), config: configOf(v), secret: secretOf(v) });
		}
		return updateAuditStreamDestination({
			id: destination.id,
			name: v.name.trim(),
			config: configOf(v),
			secret: secretOf(v),
		});
	}

	const save = useActionMutation(saveDestination, {
		outcome: { on: "screen" },
		invalidates: [orpc.auditStream.key()],
		// The server's sentence stays in the form, beside the values it is about.
		onRefusal: (error) => form.setError("root.server", { message: error.message }),
		onEntitlement: (_feature, message) => form.setError("root.server", { message }),
		form: { instance: form, fields: DESTINATION_FIELDS, keys: serverKey },
		onSuccess: (saved) => {
			form.reset(form.getValues());
			onOpenChange(false);
			// The sheet closes onto the row, but what happens next (streaming starts, the secret is not
			// shown again) is not on screen, so it is said once (row 3).
			const said = isEdit
				? t("saved", { name: saved.name })
				: saved.kind === "s3"
					? t("added", { name: saved.name })
					: t("addedSecret", { name: saved.name, secret: secretNoun(saved.kind, locale) });
			notify.done(said, { subject: `audit-stream:${saved.name}` });
		},
	});

	const unsaved = useUnsavedGuard(form);
	/** Closing asks first when there is something to lose; a pristine sheet just closes. */
	function requestOpenChange(next: boolean) {
		if (!next && unsaved.dirty && !save.isPending) {
			unsaved.guard(() => {
				form.reset();
				onOpenChange(false);
			});
			return;
		}
		onOpenChange(next);
	}

	function onSubmit(v: DestinationFormValues) {
		if (save.isPending || readOnly) return;
		form.clearErrors("root.server");
		save.submit(v);
	}

	const title = isEdit ? t(readOnly ? "view" : "edit", { name: destination.name }) : t("addTitle");
	const description = isEdit ? KIND_TITLE[destination.kind] : t("addDescription");

	return (
		<>
			<Sheet open={open} onOpenChange={requestOpenChange}>
				<SheetContent className="flex w-full flex-col sm:max-w-xl">
					<SheetHeader>
						<SheetTitle>{title}</SheetTitle>
						<SheetDescription>{description}</SheetDescription>
					</SheetHeader>
					<Form {...form}>
						<form
							id="audit-stream-destination"
							onSubmit={form.handleSubmit(onSubmit)}
							className="flex-1 space-y-5 overflow-y-auto px-4 pb-4"
							noValidate
						>
							{isEdit ? null : <KindPicker form={form} />}
							<fieldset disabled={readOnly || save.isPending} className="space-y-4">
								{isEdit ? <EditHead destination={destination} /> : null}
								{kind === "datadog" ? (
									<Alert>
										<AlertTitle>{datadogNoticeTitle(locale)}</AlertTitle>
										<AlertDescription>{datadogNotice(locale)}</AlertDescription>
									</Alert>
								) : null}
								<TextField
									form={form}
									name="name"
									label={t("name")}
									hint={t("nameHint")}
								/>
								<KindFields form={form} kind={kind} bootstrap={bootstrap} />
								{kind !== "s3" ? (
									<SecretField
										form={form}
										kind={kind}
										isEdit={isEdit}
										hasSecret={destination?.hasSecret ?? false}
										generated={generated}
										revealed={revealed}
										onReveal={() => setRevealed((r) => !r)}
										onGenerate={() => {
											form.setValue("secret", generateSigningSecret(), { shouldDirty: true, shouldValidate: true });
											setGenerated(true);
											setRevealed(true);
										}}
									/>
								) : null}
								{kind === "webhook" ? <SignatureNote /> : null}
								{isEdit && !readOnly ? (
									<p className="text-ui-sm text-text-secondary">{t("editNote")}</p>
								) : null}
							</fieldset>
							<FormRootError form={form} />
						</form>
					</Form>
					<SheetFooter className="flex-row justify-end gap-2 border-t border-border">
						<Button type="button" variant="outline" size="sm" onClick={() => requestOpenChange(false)}>
							{readOnly ? t("close") : t("cancel")}
						</Button>
						{readOnly ? null : (
							<Button type="submit" form="audit-stream-destination" size="sm" pending={save.isPending}>
								{save.isPending ? t("saving") : isEdit ? t("saveChanges") : t("addDestination")}
							</Button>
						)}
					</SheetFooter>
				</SheetContent>
			</Sheet>
			<DiscardPrompt
				{...unsaved.prompt}
				title={t("discardTitle")}
				description={isEdit ? t("discardEdit") : t("discardAdd")}
				confirmLabel={t("discardConfirm")}
			/>
		</>
	);
}

/**
 * Adding: the kind, and how delivery works, above that kind's fields in the same form. The design
 * drew this as a first step; the console keeps no step in `useState` (check:wizard-standard), and a
 * four-way choice does not earn the wizard engine, so it is one scrolling form.
 */
function KindPicker({ form }: { form: UseFormReturn<DestinationFormValues> }) {
	const kind = useWatch({ control: form.control, name: "kind" });
	const t = useTranslations("access.audit.sheet");
	const locale = useLocale();
	return (
		<div className="space-y-5">
			<div role="radiogroup" aria-label={t("kind")} className="grid gap-2">
				{KIND_ORDER.map((k) => (
					<button
						key={k}
						type="button"
						role="radio"
						aria-checked={kind === k}
						onClick={() => form.reset({ ...blankDestination(k), name: form.getValues("name") })}
						className={cn(
							"rounded-lg border px-3 py-2.5 text-left transition-colors",
							kind === k ? "border-border-strong bg-surface-muted" : "border-border hover:border-border-strong",
						)}
					>
						<span className="block text-ui-md font-medium text-text-primary">{KIND_TITLE[k]}</span>
						<span className="block text-ui-sm text-text-secondary">{kindBlurb(k, locale)}</span>
					</button>
				))}
			</div>
			<div className="space-y-1.5 rounded-lg border border-border px-3 py-2.5 text-ui-sm text-text-secondary">
				<p className="font-medium text-text-primary">{t("howDelivery")}</p>
				<p>{t("atLeastOnce")}</p>
				<p>{t("startsOnSave")}</p>
				<p>{t("ifDown")}</p>
			</div>
		</div>
	);
}

/** On edit: the kind (fixed) and, when it is not delivering, its state and last error. */
function EditHead({ destination }: { destination: AuditStreamDestinationView }) {
	const t = useTranslations("access.audit.sheet");
	const locale = useLocale();
	const badge = badgeOf(destination, locale);
	const troubled = destination.enabled && destination.state !== "active";
	return (
		<div className="space-y-2">
			{troubled ? (
				<Alert variant={destination.state === "invalid" ? "destructive" : "default"}>
					<AlertTitle>
						{badge.label}
						{destination.consecutiveFailures > 0
							? t("failedAttempts", { count: String(destination.consecutiveFailures) })
							: ""}
					</AlertTitle>
					{destination.lastError ? (
						<AlertDescription>{t("lastError", { error: destination.lastError })}</AlertDescription>
					) : null}
				</Alert>
			) : null}
			<p className="text-ui-sm text-text-secondary">
				{t.rich("kindLine", {
					kind: KIND_TITLE[destination.kind],
					em: (chunks) => <span className="text-text-primary">{chunks}</span>,
				})}
			</p>
		</div>
	);
}

/** One text field of the form. */
function TextField({
	form,
	name,
	label,
	hint,
	placeholder,
	optional = false,
}: {
	form: UseFormReturn<DestinationFormValues>;
	name: "name" | "url" | "index" | "sourcetype" | "source" | "service" | "tags" | "bucket" | "region" | "prefix" | "roleArn";
	label: string;
	hint?: ReactNode;
	placeholder?: string;
	optional?: boolean;
}) {
	const t = useTranslations("access.audit.sheet");
	return (
		<FormField
			control={form.control}
			name={name}
			render={({ field }) => (
				<FormItem>
					<FormLabel>
						{label}
						{optional ? <span className="font-normal text-text-tertiary">{t("optional")}</span> : null}
					</FormLabel>
					<FormControl>
						<Input autoComplete="off" spellCheck={false} placeholder={placeholder} {...field} />
					</FormControl>
					{hint ? <FormDescription>{hint}</FormDescription> : null}
					<FormMessage />
				</FormItem>
			)}
		/>
	);
}

/** The fields of the chosen kind. */
function KindFields({
	form,
	kind,
	bootstrap,
}: {
	form: UseFormReturn<DestinationFormValues>;
	kind: AuditStreamKind;
	bootstrap: AuditStreamBootstrap;
}) {
	const t = useTranslations("access.audit.sheet");
	const privateNote = bootstrap.privateDestinationsAllowed ? t("privateAllowed") : t("publicOnly");
	switch (kind) {
		case "webhook":
			return (
				<>
					<TextField form={form} name="url" label={t("endpointUrl")} placeholder="https://" hint={privateNote} />
					<FormField
						control={form.control}
						name="format"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{t("body")}</FormLabel>
								<div>
									<SegmentedControl<DestinationFormValues["format"]>
										value={field.value}
										onChange={field.onChange}
										options={[
											{ value: "json_array", label: t("jsonArray") },
											{ value: "ndjson", label: "NDJSON" },
										]}
										label={t("body")}
									/>
								</div>
								<FormDescription>{t("bodyHint")}</FormDescription>
							</FormItem>
						)}
					/>
				</>
			);
		case "splunk_hec":
			return (
				<>
					<TextField
						form={form}
						name="url"
						label={t("hecUrl")}
						placeholder="https://"
						hint={t("hecHint", { note: privateNote })}
					/>
					<TextField
						form={form}
						name="index"
						label={t("index")}
						optional
						hint={t("indexHint")}
					/>
					<TextField form={form} name="sourcetype" label={t("sourcetype")} optional placeholder="alethia:audit" />
					<TextField
						form={form}
						name="source"
						label={t("source")}
						optional
						placeholder="alethia"
						hint={t("sourceHint")}
					/>
				</>
			);
		case "datadog":
			return (
				<>
					<FormField
						control={form.control}
						name="site"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{t("site")}</FormLabel>
								<Select value={field.value} onValueChange={field.onChange}>
									<FormControl>
										<SelectTrigger className="w-full">
											<SelectValue />
										</SelectTrigger>
									</FormControl>
									<SelectContent>
										{AUDIT_STREAM_DATADOG_SITES.map((site) => (
											<SelectItem key={site} value={site}>
												{DATADOG_SITE_LABEL[site]}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<FormDescription>{t("siteHint")}</FormDescription>
								<FormMessage />
							</FormItem>
						)}
					/>
					<TextField form={form} name="service" label={t("service")} optional placeholder="alethia" />
					<TextField
						form={form}
						name="tags"
						label={t("tags")}
						optional
						placeholder="env:prod, source:alethia"
						hint={t("tagsHint")}
					/>
				</>
			);
		case "s3":
			return <S3Fields form={form} bootstrap={bootstrap} />;
	}
}

/** The S3 fields, with the role set-up between the bucket and the role ARN. */
function S3Fields({ form, bootstrap }: { form: UseFormReturn<DestinationFormValues>; bootstrap: AuditStreamBootstrap }) {
	const bucket = useWatch({ control: form.control, name: "bucket" });
	const prefix = useWatch({ control: form.control, name: "prefix" });
	const t = useTranslations("access.audit.sheet");
	return (
		<>
			<TextField form={form} name="bucket" label={t("bucket")} placeholder="acme-audit-archive" />
			<TextField form={form} name="region" label={t("region")} placeholder="eu-central-1" />
			<TextField
				form={form}
				name="prefix"
				label={t("prefix")}
				optional
				placeholder="alethia/"
				hint={t("prefixHint")}
			/>
			<S3TrustPanel trust={bootstrap.s3Trust} bucket={bucket.trim()} prefix={prefix.trim()} />
			<TextField
				form={form}
				name="roleArn"
				label={t("roleArn")}
				placeholder="arn:aws:iam::123456789012:role/alethia-audit-stream"
				hint={t("roleArnHint")}
			/>
		</>
	);
}

/** The secret: a password field on add, "stored, never shown again" on edit until replaced. */
function SecretField({
	form,
	kind,
	isEdit,
	hasSecret,
	generated,
	revealed,
	onReveal,
	onGenerate,
}: {
	form: UseFormReturn<DestinationFormValues>;
	kind: Exclude<AuditStreamKind, "s3">;
	isEdit: boolean;
	hasSecret: boolean;
	generated: boolean;
	revealed: boolean;
	onReveal: () => void;
	onGenerate: () => void;
}) {
	const replacing = useWatch({ control: form.control, name: "replaceSecret" });
	const secret = useWatch({ control: form.control, name: "secret" });
	const t = useTranslations("access.audit.sheet");
	const locale = useLocale();
	const noun = secretNoun(kind, locale);
	const label = t(`secretLabel.${kind}`);

	if (isEdit && !replacing) {
		return (
			<div className="space-y-1.5">
				<p className="text-ui-sm font-medium text-text-primary">{label}</p>
				<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-secondary">
					<span>
						{hasSecret ? t("stored", { noun }) : t("notStored", { noun })}
					</span>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => form.setValue("replaceSecret", true, { shouldDirty: true })}
					>
						{t("replace", { noun })}
					</Button>
				</div>
			</div>
		);
	}

	const help = t(`help.${kind}`, { token: "<token>" });

	return (
		<FormField
			control={form.control}
			name="secret"
			render={({ field }) => (
				<FormItem>
					<FormLabel>{isEdit ? t("newSecret", { noun }) : label}</FormLabel>
					<div className="flex items-center gap-2">
						<FormControl>
							<Input
								type={revealed ? "text" : "password"}
								autoComplete="new-password"
								spellCheck={false}
								className="font-mono"
								{...field}
							/>
						</FormControl>
						{generated && secret ? <CopyButton text={secret} /> : null}
						<Button type="button" variant="ghost" size="sm" onClick={onReveal}>
							{revealed ? t("hide") : t("show")}
						</Button>
						{kind === "webhook" ? (
							<Button type="button" variant="outline" size="sm" onClick={onGenerate}>
								{t("generate")}
							</Button>
						) : null}
					</div>
					<FormDescription>
						{help}
						{isEdit ? t("replacesStored") : ""}
					</FormDescription>
					<FormMessage />
					{isEdit ? (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() => {
								form.setValue("secret", "");
								form.setValue("replaceSecret", false, { shouldDirty: true });
								form.clearErrors("secret");
							}}
						>
							{t("keepCurrent")}
						</Button>
					) : null}
				</FormItem>
			)}
		/>
	);
}

/** How a receiver checks the webhook signature, with the guide's link. */
function SignatureNote() {
	const t = useTranslations("access.audit.sheet");
	return (
		<div className="space-y-2 rounded-lg border border-border px-3 py-2.5 text-ui-sm text-text-secondary">
			<p className="font-medium text-text-primary">{t("sigTitle")}</p>
			<p>{t("sigBody")}</p>
			<pre className="overflow-x-auto rounded-md bg-surface-sunken px-3 py-2 font-mono text-ui-xs text-text-primary">
				{"X-Alethia-Signature: t=<unix seconds>,v1=<hex>\nv1 = hex(HMAC-SHA256(secret, t + \".\" + body))"}
			</pre>
			<a href={VERIFY_SIGNATURE_DOCS} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-text-primary">
				{t("sigGuide")}
			</a>
		</div>
	);
}
