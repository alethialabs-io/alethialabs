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
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type UseFormReturn, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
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
	DATADOG_NOTICE,
	DATADOG_NOTICE_TITLE,
	generateSigningSecret,
	KIND_BLURB,
	KIND_ORDER,
	KIND_TITLE,
	SECRET_NOUN,
	VERIFY_SIGNATURE_DOCS,
} from "./audit-stream-copy";
import {
	blankDestination,
	configOf,
	DESTINATION_FIELDS,
	type DestinationFormValues,
	destinationFormSchema,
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
	const [step, setStep] = useState<"kind" | "fields">(isEdit ? "fields" : "kind");
	const [generated, setGenerated] = useState(false);
	const [revealed, setRevealed] = useState(false);

	const form = useForm<DestinationFormValues>({
		resolver: zodResolver(destinationFormSchema),
		defaultValues: blankDestination(),
		mode: "onSubmit",
	});

	// Reset to the destination (or a blank form) each time the sheet opens.
	const wasOpen = useRef(false);
	useEffect(() => {
		if (open && !wasOpen.current) {
			form.reset(destination ? destinationValues(destination) : blankDestination());
			setStep(destination ? "fields" : "kind");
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
		invalidates: [orpc.auditStream.key()],
		// The server's sentence stays in the form, beside the values it is about.
		onRefusal: (error) => form.setError("root.server", { message: error.message }),
		onEntitlement: (_feature, message) => form.setError("root.server", { message }),
		form: { instance: form, fields: DESTINATION_FIELDS, keys: serverKey },
		onSuccess: (saved) => {
			form.reset(form.getValues());
			onOpenChange(false);
			toast.success(isEdit ? `${saved.name} saved` : `${saved.name} added`, {
				description: isEdit
					? "It was checked again and is tried at once, from where it stopped."
					: saved.kind === "s3"
						? "Streaming starts now."
						: `Streaming starts now. The ${SECRET_NOUN[saved.kind]} is stored and will not be shown again.`,
			});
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

	const title = isEdit
		? `${readOnly ? "View" : "Edit"} ${destination.name}`
		: step === "kind"
			? "Add a destination"
			: `Add ${KIND_TITLE[kind]}`;
	const description = isEdit
		? KIND_TITLE[destination.kind]
		: step === "kind"
			? "Where should the activity log go?"
			: KIND_BLURB[kind];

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
							{step === "kind" ? (
								<KindStep form={form} />
							) : (
								<fieldset disabled={readOnly || save.isPending} className="space-y-4">
									{isEdit ? <EditHead destination={destination} /> : null}
									{kind === "datadog" ? (
										<Alert>
											<AlertTitle>{DATADOG_NOTICE_TITLE}</AlertTitle>
											<AlertDescription>{DATADOG_NOTICE}</AlertDescription>
										</Alert>
									) : null}
									<TextField
										form={form}
										name="name"
										label="Name"
										hint="Shown in this list, the alert and the owners' email."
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
										<p className="text-ui-sm text-text-secondary">
											Saving checks the destination again and clears its failures: a failing or stopped destination
											becomes active and is tried at once, from where it stopped.
										</p>
									) : null}
								</fieldset>
							)}
							<FormRootError form={form} />
						</form>
					</Form>
					<SheetFooter className="flex-row justify-end gap-2 border-t border-border">
						{step === "fields" && !isEdit ? (
							<Button type="button" variant="ghost" size="sm" onClick={() => setStep("kind")} disabled={save.isPending}>
								Back
							</Button>
						) : null}
						<Button type="button" variant="outline" size="sm" onClick={() => requestOpenChange(false)}>
							{readOnly ? "Close" : "Cancel"}
						</Button>
						{step === "kind" ? (
							<Button type="button" size="sm" onClick={() => setStep("fields")}>
								Continue
							</Button>
						) : readOnly ? null : (
							<Button type="submit" form="audit-stream-destination" size="sm" pending={save.isPending}>
								{save.isPending ? "Saving…" : isEdit ? "Save changes" : "Add destination"}
							</Button>
						)}
					</SheetFooter>
				</SheetContent>
			</Sheet>
			<DiscardPrompt
				{...unsaved.prompt}
				title="Discard your changes?"
				description={
					isEdit
						? "The changes to this destination are not saved. Closing the sheet drops them."
						: "This destination is not added yet. Closing the sheet drops what you entered, including any secret."
				}
				confirmLabel="Discard changes"
			/>
		</>
	);
}

/** Step 1 of adding: the kind, and how delivery works. */
function KindStep({ form }: { form: UseFormReturn<DestinationFormValues> }) {
	const kind = useWatch({ control: form.control, name: "kind" });
	return (
		<div className="space-y-5">
			<div role="radiogroup" aria-label="Kind" className="grid gap-2">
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
						<span className="block text-ui-sm text-text-secondary">{KIND_BLURB[k]}</span>
					</button>
				))}
			</div>
			<div className="space-y-1.5 rounded-lg border border-border px-3 py-2.5 text-ui-sm text-text-secondary">
				<p className="font-medium text-text-primary">How delivery works</p>
				<p>At least once. A retry can repeat an event; each event carries a stable id, so deduplicate on it.</p>
				<p>Starts when you save. Events written before that are not sent (no backfill).</p>
				<p>
					If the destination is down, events are kept and sent when it recovers, for as long as the activity log keeps
					them.
				</p>
			</div>
		</div>
	);
}

/** On edit: the kind (fixed) and, when it is not delivering, its state and last error. */
function EditHead({ destination }: { destination: AuditStreamDestinationView }) {
	const badge = badgeOf(destination);
	const troubled = destination.enabled && destination.state !== "active";
	return (
		<div className="space-y-2">
			{troubled ? (
				<Alert variant={destination.state === "invalid" ? "destructive" : "default"}>
					<AlertTitle>
						{badge.label}
						{destination.consecutiveFailures > 0 ? ` · ${destination.consecutiveFailures} failed attempts` : ""}
					</AlertTitle>
					{destination.lastError ? <AlertDescription>Last error: {destination.lastError}</AlertDescription> : null}
				</Alert>
			) : null}
			<p className="text-ui-sm text-text-secondary">
				Kind: <span className="text-text-primary">{KIND_TITLE[destination.kind]}</span>. To send somewhere else, add a
				new destination.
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
	return (
		<FormField
			control={form.control}
			name={name}
			render={({ field }) => (
				<FormItem>
					<FormLabel>
						{label}
						{optional ? <span className="font-normal text-text-tertiary"> optional</span> : null}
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
	const privateNote = bootstrap.privateDestinationsAllowed
		? "https:// only. This instance's operator allows private addresses."
		: "https:// only, on a public address. No user name or password in the URL.";
	switch (kind) {
		case "webhook":
			return (
				<>
					<TextField form={form} name="url" label="Endpoint URL" placeholder="https://" hint={privateNote} />
					<FormField
						control={form.control}
						name="format"
						render={({ field }) => (
							<FormItem>
								<FormLabel>Body</FormLabel>
								<div>
									<SegmentedControl<DestinationFormValues["format"]>
										value={field.value}
										onChange={field.onChange}
										options={[
											{ value: "json_array", label: "JSON array" },
											{ value: "ndjson", label: "NDJSON" },
										]}
										label="Body"
									/>
								</div>
								<FormDescription>
									One request per batch. JSON array: one array of events. NDJSON: one event per line.
								</FormDescription>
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
						label="HEC URL"
						placeholder="https://"
						hint={`Splunk Cloud: Settings › Data inputs › HTTP Event Collector. ${privateNote}`}
					/>
					<TextField
						form={form}
						name="index"
						label="Index"
						optional
						hint="Leave empty to use the token's default index. The token must be allowed to write to it."
					/>
					<TextField form={form} name="sourcetype" label="Sourcetype" optional placeholder="alethia:audit" />
					<TextField
						form={form}
						name="source"
						label="Source"
						optional
						placeholder="alethia"
						hint="Letters, digits and _ . : - / only, up to 100 characters."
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
								<FormLabel>Site</FormLabel>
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
								<FormDescription>
									The site in your Datadog URL. Alethia sends to that site&apos;s intake; you do not type a URL.
								</FormDescription>
								<FormMessage />
							</FormItem>
						)}
					/>
					<TextField form={form} name="service" label="Service" optional placeholder="alethia" />
					<TextField
						form={form}
						name="tags"
						label="Tags"
						optional
						placeholder="env:prod, team:security"
						hint="Up to 20, separated by commas: key:value or a bare key, starting with a letter."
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
	return (
		<>
			<TextField form={form} name="bucket" label="Bucket" placeholder="acme-audit-archive" />
			<TextField form={form} name="region" label="Region" placeholder="eu-central-1" />
			<TextField
				form={form}
				name="prefix"
				label="Key prefix"
				optional
				placeholder="alethia/"
				hint="Ends in “/”. Objects are written under it, one per batch."
			/>
			<S3TrustPanel trust={bootstrap.s3Trust} bucket={bucket.trim()} prefix={prefix.trim()} />
			<TextField
				form={form}
				name="roleArn"
				label="Role ARN"
				placeholder="arn:aws:iam::123456789012:role/alethia-audit-stream"
				hint="Each delivery exchanges a short-lived token for credentials with this role. Nothing to rotate."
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
	const noun = SECRET_NOUN[kind];
	const label = noun.charAt(0).toUpperCase() + noun.slice(1);

	if (isEdit && !replacing) {
		return (
			<div className="space-y-1.5">
				<p className="text-ui-sm font-medium text-text-primary">{label}</p>
				<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-secondary">
					<span>
						{hasSecret ? `A ${noun} is stored. It is never shown again.` : `No ${noun} is stored.`}
					</span>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => form.setValue("replaceSecret", true, { shouldDirty: true })}
					>
						Replace {noun}
					</Button>
				</div>
			</div>
		);
	}

	const help =
		kind === "webhook"
			? "At least 16 characters. Put the same value in your receiver. Once saved it is never shown again; you can replace it later."
			: kind === "splunk_hec"
				? "Sent as “Authorization: Splunk <token>”. Once saved it is never shown again."
				: "An API key, not an application key. Once saved it is never shown again.";

	return (
		<FormField
			control={form.control}
			name="secret"
			render={({ field }) => (
				<FormItem>
					<FormLabel>{isEdit ? `New ${noun}` : label}</FormLabel>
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
							{revealed ? "Hide" : "Show"}
						</Button>
						{kind === "webhook" ? (
							<Button type="button" variant="outline" size="sm" onClick={onGenerate}>
								Generate
							</Button>
						) : null}
					</div>
					<FormDescription>
						{help}
						{isEdit ? " Saving replaces the stored one." : ""}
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
							Keep current
						</Button>
					) : null}
				</FormItem>
			)}
		/>
	);
}

/** How a receiver checks the webhook signature, with the guide's link. */
function SignatureNote() {
	return (
		<div className="space-y-2 rounded-lg border border-border px-3 py-2.5 text-ui-sm text-text-secondary">
			<p className="font-medium text-text-primary">Checking the signature</p>
			<p>
				Every request carries this header. Recompute the HMAC over the timestamp, a dot and the raw body, compare in
				constant time, and refuse old timestamps.
			</p>
			<pre className="overflow-x-auto rounded-md bg-surface-sunken px-3 py-2 font-mono text-ui-xs text-text-primary">
				{"X-Alethia-Signature: t=<unix seconds>,v1=<hex>\nv1 = hex(HMAC-SHA256(secret, t + \".\" + body))"}
			</pre>
			<Link href={VERIFY_SIGNATURE_DOCS} className="underline underline-offset-2 hover:text-text-primary">
				Verify the signature (guide, with code)
			</Link>
		</div>
	);
}
