"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SSO provider editor Sheet — an AccordionForm (Protocol → Provider → Alethia's details for your
// IdP → Your IdP's details → mapping → Review) with a persistent footer submit. Registration and
// edits go through the registerSsoProvider / updateSsoProvider server actions — the write path the
// CLI shares (#8317). An edit merges into the stored config, so an untouched secret is preserved.
//
// #8363 (design signed off 2026-12-04): SAML HAS NO "ISSUER" FIELD. On a SAML provider the plugin's
// issuer is OUR SP entity id, which Alethia sets, so the sheet shows it read-only beside the ACS and
// SP metadata URLs for the admin to copy into their IdP, and asks only for the IdP's own details —
// by metadata URL, by metadata file, or by hand. Metadata fills the three manual fields and the
// admin sees them before registering; only those three are saved. OIDC keeps "Issuer URL", and its
// redirect URI now shows before saving too.
//
// #6129: both writes go through `useActionMutation` — pending state that disables the submit (the
// double-submit guard), field errors under their fields, the plugin's refusal shown in the form
// beside the values it is about (#5445), and every `sso.*` read invalidated. The sheet TRACKS DIRTY
// STATE: an edit with no change cannot be saved, and closing it with unsaved changes asks first.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate } from "@repo/format";
import { KeyRound } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { FormProvider, type UseFormReturn, useForm, useWatch } from "react-hook-form";
import {
	describeSamlCertificate,
	readSamlIdpMetadata,
	registerSsoProvider,
	type SsoProviderRow,
	type SsoRegisterInput,
	updateSsoProvider,
} from "@/app/server/actions/sso";
import { DiscardPrompt, useUnsavedGuard } from "@/components/confirm/use-unsaved-guard";
import { AccordionForm, type FormSectionDef } from "@/components/forms/accordion-form";
import { FormRootError } from "@/components/forms/form-root-error";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { ssoReadKeys } from "@/lib/query/use-sso-query";
import type { SamlCertificateSummary } from "@/lib/sso/certificate";
import type { SamlIdpDetails } from "@/lib/sso/provider-writes";
import { samlSpEntityId } from "@/lib/sso/sp-urls";
import {
	type SamlIdpSource,
	type SsoProviderInput,
	ssoProviderSchema,
} from "@/lib/validations/sso";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { SegmentedControl } from "@repo/ui/segmented-control";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
} from "@repo/ui/sheet";
import { Skeleton } from "@repo/ui/skeleton";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { OidcSpRows, SamlSpRows } from "./sp-details";

interface ProviderSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The provider being edited, or null to register a new one. */
	provider: SsoProviderRow | null;
	canManage: boolean;
	/** The public origin the SP URLs are built on (the SSO bootstrap's). */
	origin: string;
}

const BLANK: SsoProviderInput = {
	type: "oidc",
	providerId: "",
	domain: "",
	issuer: "",
	clientId: "",
	clientSecret: "",
	idpSource: "url",
	idpMetadataUrl: "",
	idpEntityId: "",
	entryPoint: "",
	cert: "",
	useStandardSpEntityId: false,
	mappingEmail: "",
	mappingName: "",
};

/** The form's fields a server validation message can be placed under. */
const SSO_FIELDS = [
	"providerId",
	"domain",
	"issuer",
	"clientId",
	"clientSecret",
	"idpEntityId",
	"entryPoint",
	"cert",
] as const satisfies readonly (keyof SsoProviderInput)[];

/** What each IdP calls the IdP-side SAML fields, shown under each. */
const IDP_HINTS = {
	metadataUrl:
		"Okta: Metadata URL · Entra: App Federation Metadata Url. Read once now; we store what it says, not the URL.",
	metadataFile: "The XML your IdP's SAML app offers for download (Okta: Identity Provider metadata · Entra: Federation Metadata XML).",
	entityId: "Also called Issuer (GitHub, Okta) or Microsoft Entra Identifier. It is your IdP's id, not ours.",
	ssoUrl: "Also called Sign on URL (GitHub), Login URL (Entra), SSO URL. Must start with https://",
	cert: "Paste the PEM. Entra: Certificate (Base64) · GitHub: Public Certificate.",
} as const;

const SOURCE_OPTIONS: { value: SamlIdpSource; label: string }[] = [
	{ value: "url", label: "Metadata URL" },
	{ value: "file", label: "Metadata file" },
	{ value: "manual", label: "Enter manually" },
];

/** Drops empty strings so we never persist a blank mapping override. */
function mappingOf(v: SsoProviderInput): { email?: string; name?: string } | undefined {
	const m: { email?: string; name?: string } = {};
	if (v.mappingEmail) m.email = v.mappingEmail;
	if (v.mappingName) m.name = v.mappingName;
	return Object.keys(m).length > 0 ? m : undefined;
}

/** The registration the server action takes, from the form's values. SAML sends no issuer. */
function registrationOf(values: SsoProviderInput): SsoRegisterInput {
	const mapping = mappingOf(values);
	if (values.type === "oidc") {
		return {
			providerId: values.providerId,
			domain: values.domain,
			issuer: values.issuer ?? "",
			settings: { type: "oidc", clientId: values.clientId ?? "", clientSecret: values.clientSecret ?? "", mapping },
		};
	}
	return {
		providerId: values.providerId,
		domain: values.domain,
		settings: {
			type: "saml",
			entryPoint: values.entryPoint ?? "",
			cert: values.cert ?? "",
			idpEntityId: values.idpEntityId ?? "",
			mapping,
		},
	};
}

/** A certificate's summary line: subject, then fingerprint and expiry. */
function certificateLine(cert: SamlCertificateSummary): string {
	const fp = cert.sha256.length > 17 ? `${cert.sha256.slice(0, 8)}…${cert.sha256.slice(-5)}` : cert.sha256;
	return `SHA-256 ${fp} · ${cert.expired ? "expired" : "valid until"} ${formatDate(cert.notAfter)}`;
}

/**
 * The editor sheet for one identity provider: a new one, or the stored `provider`.
 */
export function ProviderSheet({ open, onOpenChange, provider, canManage, origin }: ProviderSheetProps) {
	const [openSection, setOpenSection] = useState("protocol");
	const isEdit = provider != null;
	const mode = isEdit ? "edit" : "create";
	/** The SP entity id a provider id gets — the stored one when editing. */
	const spEntityIdFor = (providerId: string) =>
		provider?.type === "saml" ? provider.issuer : samlSpEntityId(origin, providerId);

	const form = useForm<SsoProviderInput>({
		resolver: zodResolver(ssoProviderSchema(mode, { spEntityId: spEntityIdFor })),
		defaultValues: BLANK,
		mode: "onChange",
	});

	// What the IdP's metadata said, shown beside the fields it filled; and the pasted certificate's summary.
	const [metadata, setMetadata] = useState<SamlIdpDetails | null>(null);
	const [certSummary, setCertSummary] = useState<SamlCertificateSummary | null>(null);

	const wasOpen = useRef(false);
	useEffect(() => {
		if (open && !wasOpen.current) {
			form.reset(
				provider
					? {
							...BLANK,
							// A row with neither config reports "unknown"; default the editor to OIDC.
							type: provider.type === "saml" ? "saml" : "oidc",
							providerId: provider.providerId,
							domain: provider.domain,
							issuer: provider.type === "saml" ? "" : provider.issuer,
							clientId: provider.clientId ?? "",
							idpSource: "manual",
							idpEntityId: provider.idpEntityId ?? "",
							entryPoint: provider.ssoUrl ?? "",
						}
					: BLANK,
			);
			setMetadata(null);
			setCertSummary(null);
			setOpenSection("protocol");
		}
		wasOpen.current = open;
	}, [open, provider, form]);

	// Subscribing here re-renders the sheet, so the sections below (whose `fields` swap per protocol
	// and per source) are rebuilt on a switch.
	const type = useWatch({ control: form.control, name: "type" });
	const source = useWatch({ control: form.control, name: "idpSource" });
	const providerIdValue = useWatch({ control: form.control, name: "providerId" });
	const useStandard = useWatch({ control: form.control, name: "useStandardSpEntityId" });
	const errors = form.formState.errors;

	/** The edit or the registration (both server actions over the shared write path) for these values. */
	function saveProvider(v: SsoProviderInput): Promise<ActionResult<unknown>> {
		if (!provider) return registerSsoProvider(registrationOf(v));
		const saml = provider.type === "saml";
		return updateSsoProvider({
			id: provider.id,
			domain: v.domain || undefined,
			issuer: !saml && v.issuer ? v.issuer : undefined,
			clientId: v.clientId || undefined,
			clientSecret: v.clientSecret || undefined,
			entryPoint: v.entryPoint || undefined,
			cert: v.cert || undefined,
			idpEntityId: saml && v.idpEntityId ? v.idpEntityId : undefined,
			useStandardSpEntityId: saml && v.useStandardSpEntityId ? true : undefined,
			mapping: mappingOf(v),
		});
	}

	const save = useActionMutation(saveProvider, {
		invalidates: ssoReadKeys(),
		successMessage: () =>
			isEdit ? "Provider updated" : "Provider registered. Verify its domain to turn on sign-in.",
		// The plugin's refusal stays in the form that caused it, beside the values it is about —
		// not a toast that is gone before an admin has read which value the IdP refused (#5445).
		onRefusal: (error) => form.setError("root.server", { message: error.message }),
		form: { instance: form, fields: SSO_FIELDS },
		onSuccess: () => {
			form.reset(form.getValues());
			onOpenChange(false);
		},
	});
	const saving = save.isPending;

	/** Fills the three manual fields from what the metadata said, preselecting the certificate valid longest. */
	function applyMetadata(details: SamlIdpDetails) {
		setMetadata(details);
		const opts = { shouldValidate: true, shouldDirty: true } as const;
		form.setValue("idpEntityId", details.entityId, opts);
		form.setValue("entryPoint", details.ssoUrl, opts);
		form.setValue("cert", details.cert, opts);
		setCertSummary(details.certificates.find((c) => c.pem === details.cert) ?? null);
	}

	const reading = useActionMutation(readSamlIdpMetadata, {
		invalidates: [],
		onSuccess: (details) => applyMetadata(details),
		// A document the reader refused is a message about THAT input, so it sits under it.
		onRefusal: (error) => {
			setMetadata(null);
			form.setError(source === "file" ? "root.metadataFile" : "idpMetadataUrl", { message: error.message });
		},
	});

	const describing = useActionMutation(describeSamlCertificate, {
		invalidates: [],
		onSuccess: (summary) => {
			setCertSummary(summary);
			if (!summary) {
				form.setError("cert", {
					message: "This is not a certificate. Paste the whole block from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.",
				});
			} else if (summary.expired) {
				form.setError("cert", {
					message: `This certificate expired on ${formatDate(summary.notAfter)}, so sign-in would fail. Download the current one from your IdP.`,
				});
			}
		},
	});

	/** Reads the metadata URL the admin typed, once. */
	function readUrl() {
		const url = form.getValues("idpMetadataUrl")?.trim();
		if (!url || reading.isPending) return;
		form.clearErrors("idpMetadataUrl");
		reading.submit({ url });
	}

	/** Reads the metadata file the admin chose. */
	async function readFile(file: File | undefined) {
		if (!file || reading.isPending) return;
		form.clearErrors("root.metadataFile");
		reading.submit({ xml: await file.text() });
	}

	/** Summarises the pasted certificate when the field is left. */
	function describeCert() {
		const cert = form.getValues("cert")?.trim();
		if (!cert) {
			setCertSummary(null);
			return;
		}
		describing.submit({ cert });
	}

	function onSubmit(v: SsoProviderInput) {
		if (save.isPending) return;
		form.clearErrors("root.server");
		save.mutate(v);
	}

	// Asked when the sheet is closed with unsaved changes: discard them, or keep editing.
	const unsaved = useUnsavedGuard(form);
	const dirty = unsaved.dirty;
	/** Closing asks first when there is something to lose; a pristine sheet just closes. */
	function requestOpenChange(next: boolean) {
		if (!next && dirty && !save.isPending) {
			unsaved.guard(() => {
				form.reset();
				onOpenChange(false);
			});
			return;
		}
		onOpenChange(next);
	}

	const providerId = isEdit ? provider.providerId : (providerIdValue ?? "");
	// A provider registered before #8363 may hold its IdP's entity id as its SP entity id.
	const legacySpEntityId =
		provider?.type === "saml" && provider.idpEntityId !== null && provider.issuer === provider.idpEntityId;
	const standardSpEntityId = providerId ? samlSpEntityId(origin, providerId) : null;
	const shownSpEntityId = isEdit && provider.type === "saml" ? (useStandard ? standardSpEntityId : provider.issuer) : null;
	const mappingNoun = type === "saml" ? "attribute" : "claim";
	const busyReading = reading.isPending;

	const sections: FormSectionDef<SsoProviderInput>[] = [
		{
			id: "protocol",
			title: "Protocol",
			hint: "Which standard your identity provider speaks.",
			fields: ["type"],
			summary: (v) => (v.type === "saml" ? "SAML 2.0" : "OIDC") + (isEdit ? " · fixed once registered" : ""),
			body: (v) => (
				<div className="flex gap-2">
					{(["oidc", "saml"] as const).map((t) => (
						<button
							key={t}
							type="button"
							disabled={!canManage || isEdit}
							onClick={() => form.setValue("type", t, { shouldValidate: true, shouldDirty: true })}
							className={cn(
								"flex-1 rounded-lg border px-3 py-2.5 text-left transition-colors",
								v.type === t ? "border-border-strong bg-surface-muted" : "border-border hover:border-border-strong",
								(isEdit || !canManage) && "opacity-60",
							)}
						>
							<div className="text-ui-md font-medium text-text-primary">{t === "oidc" ? "OIDC" : "SAML 2.0"}</div>
							<div className="text-ui-xs text-text-tertiary">
								{t === "oidc" ? "OpenID Connect (Okta, Entra ID, Auth0…)" : "SAML assertions (Okta, Entra ID, ADFS, OneLogin…)"}
							</div>
						</button>
					))}
				</div>
			),
		},
		{
			id: "provider",
			title: "Provider",
			hint: "A name for this connection and the email domain it signs people in for.",
			fields: isEdit ? ["domain"] : ["providerId", "domain"],
			summary: (v) => [v.providerId || provider?.providerId, v.domain].filter(Boolean).join(" · "),
			body: () => (
				<div className="space-y-3">
					{!isEdit && (
						<Field
							label="Provider id"
							placeholder="okta"
							hint="Lowercase letters, numbers and dashes. It goes into the URLs below and into the DNS record, so it cannot change later."
							error={errors.providerId?.message}
							disabled={!canManage}
							{...form.register("providerId")}
						/>
					)}
					<Field
						label="Email domain"
						placeholder="acme.com"
						hint="You prove you own it with a DNS record after saving."
						error={errors.domain?.message}
						disabled={!canManage}
						{...form.register("domain")}
					/>
				</div>
			),
		},
		{
			id: "sp",
			title: "Alethia's details for your IdP",
			hint:
				type === "saml"
					? "Create a SAML app in your identity provider and paste these. They are filled in once you enter a provider id."
					: "Create an OIDC web application in your identity provider and add this redirect URI.",
			fields: [],
			complete: () => providerId !== "",
			summary: () => (type === "saml" ? "3 values to copy" : "1 value to copy"),
			body: () => (
				<div className="space-y-3">
					{legacySpEntityId && !useStandard && (
						<div className="space-y-2 rounded-md border border-border-strong px-3 py-2.5 text-ui-sm text-text-secondary">
							<p className="font-medium text-text-primary">
								This provider&apos;s SP entity ID is the same as your IdP&apos;s entity ID.
							</p>
							<p>
								It was registered before the form told the two apart. Your IdP has to send assertions for this
								exact value, so it is kept as it is. To move to the standard value, change it here and the
								Audience URI in your IdP at the same time.
							</p>
							<DisabledReason
								reason={
									!canManage
										? "Only an active organization owner or admin can manage identity providers."
										: provider.linkedAccounts > 0
											? `${provider.linkedAccounts} ${provider.linkedAccounts === 1 ? "person signs" : "people sign"} in through ${provider.providerId}. Changing the SP entity ID would lock them out.`
											: null
								}
							>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={!canManage || provider.linkedAccounts > 0}
									onClick={() => form.setValue("useStandardSpEntityId", true, { shouldDirty: true })}
								>
									Use the standard SP entity ID
								</Button>
							</DisabledReason>
						</div>
					)}
					<div className="rounded-lg border border-border">
						{type === "saml" ? (
							<SamlSpRows
								origin={origin}
								providerId={providerId}
								spEntityId={shownSpEntityId}
								spEntityIdBadge={legacySpEntityId ? (useStandard ? "new" : "stored") : undefined}
							/>
						) : (
							<OidcSpRows origin={origin} providerId={providerId} />
						)}
					</div>
				</div>
			),
		},
		{
			id: "idp",
			title: "Your IdP's details",
			hint:
				type === "oidc"
					? "From your IdP's OIDC application."
					: "Your IdP shows these after you create the SAML app. A metadata URL is easiest: we read the rest from it.",
			// Fields SWAP on protocol — AccordionForm reads `fields` fresh each render, so
			// validation/advance only ever considers the active branch.
			fields: type === "oidc" ? ["issuer", "clientId", "clientSecret"] : ["idpEntityId", "entryPoint", "cert"],
			complete: (v) =>
				v.type === "oidc"
					? Boolean(v.issuer && v.clientId && (isEdit || v.clientSecret))
					: Boolean(v.idpEntityId && v.entryPoint && (isEdit || v.cert)),
			summary: (v) => (v.type === "oidc" ? (v.issuer ?? "") : (v.idpEntityId ?? "")),
			body: () =>
				type === "oidc" ? (
					<div className="space-y-3">
						<Field
							label="Issuer URL"
							placeholder="https://acme.okta.com"
							hint="The OIDC issuer. We read its discovery document at /.well-known/openid-configuration."
							error={errors.issuer?.message}
							disabled={!canManage}
							{...form.register("issuer")}
						/>
						<Field
							label="Client ID"
							placeholder="0oa1b2c3…"
							error={errors.clientId?.message}
							disabled={!canManage}
							{...form.register("clientId")}
						/>
						<Field
							label="Client secret"
							type="password"
							placeholder={isEdit ? "•••••• (unchanged)" : "…"}
							hint={isEdit ? "Leave blank to keep the stored secret." : "Stored encrypted. Never shown again."}
							error={errors.clientSecret?.message}
							disabled={!canManage}
							{...form.register("clientSecret")}
						/>
					</div>
				) : (
					<SamlIdpFields
						form={form}
						source={source}
						canManage={canManage}
						isEdit={isEdit}
						reading={busyReading}
						metadata={metadata}
						certSummary={certSummary}
						storedCert={provider?.cert ?? null}
						onReadUrl={readUrl}
						onReadFile={readFile}
						onCertBlur={describeCert}
						onPickCertificate={(pem) => {
							form.setValue("cert", pem, { shouldValidate: true, shouldDirty: true });
							setCertSummary(metadata?.certificates.find((c) => c.pem === pem) ?? null);
						}}
					/>
				),
		},
		{
			id: "mapping",
			title: type === "saml" ? "Attribute mapping" : "Claim mapping",
			hint: `Optional. Which ${mappingNoun}s carry a person's email and name. Leave blank for the defaults.`,
			fields: [],
			complete: () => true,
			summary: (v) => [v.mappingEmail, v.mappingName].filter(Boolean).join(" · ") || "defaults",
			body: () => (
				<div className="grid gap-2 sm:grid-cols-2">
					<Field
						label={`Email ${mappingNoun}`}
						placeholder="email (default)"
						disabled={!canManage}
						{...form.register("mappingEmail")}
					/>
					<Field
						label={`Name ${mappingNoun}`}
						placeholder="name (default)"
						disabled={!canManage}
						{...form.register("mappingName")}
					/>
				</div>
			),
		},
		{
			id: "review",
			title: "Review",
			fields: [],
			terminal: true,
			complete: () => true,
			summary: () => "",
			body: (v) => (
				<div className="space-y-1.5 text-ui-sm text-text-secondary">
					<Row k="Protocol" v={v.type === "saml" ? "SAML 2.0" : "OIDC"} />
					<Row k="Provider id" v={providerId || "—"} />
					<Row k="Email domain" v={v.domain || "—"} />
					{v.type === "saml" ? (
						<>
							<Row
								k="SP entity ID (ours)"
								v={(isEdit ? shownSpEntityId : standardSpEntityId) ?? "—"}
							/>
							<Row k="IdP entity ID (yours)" v={v.idpEntityId || "—"} />
							<Row
								k="Certificate"
								v={
									certSummary
										? `${certSummary.expired ? "expired" : "valid until"} ${formatDate(certSummary.notAfter)}`
										: isEdit && provider.cert
											? `stored, valid until ${formatDate(provider.cert.notAfter)}`
											: "—"
								}
							/>
						</>
					) : (
						<Row k="Issuer URL" v={v.issuer || "—"} />
					)}
					{!isEdit && (
						<p className="pt-1 text-ui-xs text-text-tertiary">
							After registering, publish the DNS TXT record shown on the provider to verify {v.domain || "the domain"}.
							Sign-in stays off until it is verified.
						</p>
					)}
				</div>
			),
		},
	];

	return (
		<>
			<Sheet open={open} onOpenChange={requestOpenChange}>
				<SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
					<SheetHeader className="gap-3 border-b border-border/60 p-5">
						<div className="flex items-center gap-3">
							<span className="flex size-10 items-center justify-center rounded-lg border border-border/60 bg-muted/30">
								<KeyRound size={18} className="text-text-secondary" />
							</span>
							<div>
								<SheetTitle className="font-display text-base">
									{isEdit ? "Edit provider" : "Connect an identity provider"}
								</SheetTitle>
								<SheetDescription className="text-xs">
									{isEdit ? provider.providerId : "Register your IdP so your team can sign in with SSO."}
								</SheetDescription>
							</div>
						</div>
					</SheetHeader>
					<FormProvider {...form}>
						<div className="flex-1 overflow-y-auto p-5">
							<AccordionForm sections={sections} open={openSection} onOpenChange={setOpenSection} />
							{/* The IdP plugin's refusal of the last save or registration, and a server message about
							    no field the sheet renders. */}
							<FormRootError form={form} className="mt-4" />
						</div>
						<SheetFooter className="flex-row items-center justify-between border-t border-border/60 p-4">
							<Button type="button" variant="ghost" size="sm" onClick={() => requestOpenChange(false)}>
								{canManage ? "Cancel" : "Close"}
							</Button>
							{/* A member who may not write reads and copies everything; there is nothing to save. */}
							{canManage && (
								<Button
									type="button"
									size="sm"
									pending={saving}
									// An edit with nothing changed has nothing to save; a registration always does. A
									// metadata read in flight is about to change the values, so nothing is sent before it ends.
									disabled={busyReading || (isEdit && !dirty)}
									onClick={() => void form.handleSubmit(onSubmit)()}
								>
									{saving ? (isEdit ? "Saving…" : "Registering…") : isEdit ? "Save changes" : "Register provider"}
								</Button>
							)}
						</SheetFooter>
					</FormProvider>
				</SheetContent>
			</Sheet>
			<DiscardPrompt
				{...unsaved.prompt}
				title="Discard your changes?"
				description={
					isEdit
						? "The changes to this provider are not saved. Closing the editor drops them."
						: "This provider is not registered yet. Closing the editor drops what you entered."
				}
				confirmLabel="Discard changes"
			/>
		</>
	);
}

/**
 * "Your IdP's details" for SAML: where the details come from (metadata URL, metadata file, or by
 * hand), then the three fields every source ends in — so the admin always sees, and can correct,
 * exactly what will be saved. Switching source keeps what was typed until a read replaces it.
 */
function SamlIdpFields({
	form,
	source,
	canManage,
	isEdit,
	reading,
	metadata,
	certSummary,
	storedCert,
	onReadUrl,
	onReadFile,
	onCertBlur,
	onPickCertificate,
}: {
	form: UseFormReturn<SsoProviderInput>;
	source: SamlIdpSource;
	canManage: boolean;
	isEdit: boolean;
	reading: boolean;
	metadata: SamlIdpDetails | null;
	certSummary: SamlCertificateSummary | null;
	storedCert: SamlCertificateSummary | null;
	onReadUrl: () => void;
	onReadFile: (file: File | undefined) => void;
	onCertBlur: () => void;
	onPickCertificate: (pem: string) => void;
}) {
	const errors = form.formState.errors;
	const certId = useId();
	const fileId = useId();
	const certValue = useWatch({ control: form.control, name: "cert" });
	const fileError = errors.root?.metadataFile?.message;
	const certRegistration = form.register("cert");
	return (
		<div className="space-y-3">
			<SegmentedControl
				label="Where your IdP's details come from"
				options={SOURCE_OPTIONS}
				value={source}
				onChange={(next) => form.setValue("idpSource", next)}
			/>

			{source === "url" && (
				<div className="space-y-1.5">
					<div className="flex items-end gap-2">
						<div className="flex-1">
							<Field
								label="IdP metadata URL"
								placeholder="https://acme.okta.com/app/…/sso/saml/metadata"
								error={errors.idpMetadataUrl?.message}
								disabled={!canManage || reading}
								{...form.register("idpMetadataUrl", { onBlur: onReadUrl })}
							/>
						</div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							pending={reading}
							disabled={!canManage}
							onClick={onReadUrl}
							className={errors.idpMetadataUrl ? "mb-5" : undefined}
						>
							{reading ? "Reading…" : "Read"}
						</Button>
					</div>
					{!errors.idpMetadataUrl && <p className="text-ui-xs text-text-tertiary">{IDP_HINTS.metadataUrl}</p>}
				</div>
			)}

			{source === "file" && (
				<div className="space-y-1.5">
					<Label htmlFor={fileId} className="text-ui-xs text-text-tertiary">
						IdP metadata file
					</Label>
					<Input
						id={fileId}
						type="file"
						accept=".xml,application/xml,text/xml,application/samlmetadata+xml"
						disabled={!canManage || reading}
						onChange={(event) => void onReadFile(event.target.files?.[0])}
					/>
					{fileError ? (
						<p className="text-destructive text-xs">{fileError}</p>
					) : (
						<p className="text-ui-xs text-text-tertiary">{IDP_HINTS.metadataFile}</p>
					)}
				</div>
			)}

			{metadata && source !== "manual" && (
				<div className="rounded-md border border-border px-3 py-2 text-ui-xs text-text-secondary">
					<p className="font-medium text-text-primary">Read just now. Check these three before you register.</p>
					<p>They are what we store. The URL is not kept, so a later change in your IdP needs an edit here.</p>
				</div>
			)}

			{reading ? (
				<div className="space-y-3" aria-busy>
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-20 w-full" />
				</div>
			) : (
				<>
					<Field
						label="IdP entity ID"
						placeholder="http://www.okta.com/exk1a2b3c4d5e6f7g8h9"
						hint={IDP_HINTS.entityId}
						error={errors.idpEntityId?.message}
						disabled={!canManage}
						{...form.register("idpEntityId")}
					/>
					<Field
						label="IdP single sign-on URL"
						placeholder="https://acme.okta.com/app/…/sso/saml"
						hint={IDP_HINTS.ssoUrl}
						error={errors.entryPoint?.message}
						disabled={!canManage}
						{...form.register("entryPoint")}
					/>
					<div className="space-y-1.5">
						<Label htmlFor={certId} className="text-ui-xs text-text-tertiary">
							IdP signing certificate (X.509)
						</Label>
						{metadata && metadata.certificates.length > 1 && (
							<fieldset className="space-y-1">
								<legend className="text-ui-xs text-text-tertiary">
									Your IdP lists {metadata.certificates.length} signing certificates. The one valid longest is
									selected.
								</legend>
								{metadata.certificates.map((c) => (
									<label key={c.sha256} className="flex items-center gap-2 text-ui-xs text-text-secondary">
										<input
											type="radio"
											name="metadata-cert"
											checked={certValue === c.pem}
											disabled={!canManage}
											onChange={() => onPickCertificate(c.pem)}
										/>
										{c.subject} · {certificateLine(c)}
									</label>
								))}
							</fieldset>
						)}
						<Textarea
							id={certId}
							rows={4}
							className="font-mono text-ui-xs"
							placeholder={
								isEdit ? "•••••• (unchanged — paste a new certificate to rotate)" : "-----BEGIN CERTIFICATE-----"
							}
							disabled={!canManage}
							{...certRegistration}
							onBlur={(event) => {
								void certRegistration.onBlur(event);
								onCertBlur();
							}}
						/>
						{errors.cert ? (
							<p className="text-destructive text-xs">{errors.cert.message}</p>
						) : certSummary ? (
							<p className="text-ui-xs text-text-secondary">
								{certSummary.subject} · {certificateLine(certSummary)}
							</p>
						) : isEdit && storedCert ? (
							<p className="text-ui-xs text-text-tertiary">
								Stored: {storedCert.subject} · {certificateLine(storedCert)}. The stored certificate is kept
								unless you replace it. Rotating in your IdP? Read its metadata again, or paste the new
								certificate here.
							</p>
						) : (
							<p className="text-ui-xs text-text-tertiary">{IDP_HINTS.cert}</p>
						)}
					</div>
				</>
			)}
		</div>
	);
}

/** A labelled input with an optional hint + error. Forwards RHF's register props. */
function Field({
	label,
	hint,
	error,
	...props
}: React.ComponentProps<typeof Input> & {
	label: string;
	hint?: string;
	error?: string;
}) {
	const id = useId();
	return (
		<div className="space-y-1.5">
			<Label htmlFor={id} className="text-ui-xs text-text-tertiary">
				{label}
			</Label>
			<Input id={id} autoComplete="off" {...props} />
			{hint && !error && <p className="text-ui-xs text-text-tertiary">{hint}</p>}
			{error && <p className="text-destructive text-xs">{error}</p>}
		</div>
	);
}

/** One review line: a label and its value. */
function Row({ k, v }: { k: string; v: string }) {
	return (
		<div className="flex gap-2">
			<span className="shrink-0 text-text-tertiary">{k}:</span>
			<span className="truncate">{v}</span>
		</div>
	);
}
