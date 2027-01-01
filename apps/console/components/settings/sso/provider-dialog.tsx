"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SSO provider editor — a 680 modal (org settings design 2026-12-30, Δ1; S7: modals, never side
// sheets) holding an AccordionForm (Protocol → Provider → Alethia's details for your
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
//
// ONE MODAL FOR EVERY STORED DETAIL (org settings design 2026-12-31, Δ1). The provider list is a table
// now, and this modal is where a provider's details live: Alethia's values for the IdP (with the
// Start URL), and the IdP's values as stored. A viewer without `member:manage_members` opens the same
// modal READ-ONLY: every value is drawn as text at full strength — never a disabled field, whose value
// a dimmed control hides (worst in dark) — and the footer offers Close alone.
//
// A refusal sits in the footer beside the button it refused (2026-12-30, decision 4); field errors stay
// under their fields. When the SP entity ID is our metadata URL it is shown once (2026-12-30, Δ3).

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate } from "@repo/format";
import { useLocale, useTranslations } from "next-intl";
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { FormProvider, type UseFormReturn, useForm, useFormContext, useWatch } from "react-hook-form";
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
import { samlSpEntityId, samlSpUrls } from "@/lib/sso/sp-urls";
import { dateLocaleFor } from "@/i18n/locales";
import {
	type SamlIdpSource,
	type SsoProviderInput,
	ssoProviderSchema,
} from "@/lib/validations/sso";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { Skeleton } from "@repo/ui/skeleton";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { CopyRow, OidcSpRows, SamlSpRows } from "./sp-details";

/** The props of {@link ProviderDialog}. */
export interface ProviderDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The provider being edited (or read), or null to register a new one. */
	provider: SsoProviderRow | null;
	/** The viewer holds `member:manage_members`; without it the modal is read-only. */
	canManage: boolean;
	/** The public origin the SP URLs are built on (the SSO bootstrap's). */
	origin: string;
	/** The addressed organization's slug, for the SP-initiated Start URL of a stored provider. */
	slug: string;
}

/** True inside a read-only modal: every field draws its value as text. */
const ReadOnlyContext = createContext(false);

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

/** Where the SAML IdP details come from, in the order the segmented control offers them. */
const SOURCES: readonly SamlIdpSource[] = ["url", "file", "manual"];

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

/** A certificate's SHA-256 fingerprint, shortened to its ends for a summary line. */
function shortFingerprint(cert: SamlCertificateSummary): string {
	return cert.sha256.length > 17 ? `${cert.sha256.slice(0, 8)}…${cert.sha256.slice(-5)}` : cert.sha256;
}

/**
 * The editor modal for one IdP: a new one, or the stored `provider` — read-only for a viewer who may
 * not manage providers.
 */
export function ProviderDialog({ open, onOpenChange, provider, canManage, origin, slug }: ProviderDialogProps) {
	const t = useTranslations("access.sso.sheet");
	const dateLocale = dateLocaleFor(useLocale());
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
			// A stored provider opens on Alethia's details for the IdP, the step people come back for
			// (org settings design 2026-12-31, the Edit provider state); a new one starts at Protocol.
			setOpenSection(provider ? "sp" : "protocol");
		}
		wasOpen.current = open;
	}, [open, provider, form]);

	// Subscribing here re-renders the modal, so the sections below (whose `fields` swap per protocol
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
		// The provider's row and the modal show the saved values.
		outcome: { on: "screen" },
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
		outcome: { on: "screen" }, // the read values fill the form
		onSuccess: (details) => applyMetadata(details),
		// A document the reader refused is a message about THAT input, so it sits under it.
		onRefusal: (error) => {
			setMetadata(null);
			form.setError(source === "file" ? "root.metadataFile" : "idpMetadataUrl", { message: error.message });
		},
	});

	const describing = useActionMutation(describeSamlCertificate, {
		invalidates: [],
		outcome: { on: "screen" },
		onSuccess: (summary) => {
			setCertSummary(summary);
			if (!summary) {
				form.setError("cert", {
					message: t("notACert"),
				});
			} else if (summary.expired) {
				form.setError("cert", {
					message: t("certExpired", { date: formatDate(summary.notAfter, "date", undefined, dateLocale) }),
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

	// Asked when the modal is closed with unsaved changes: discard them, or keep editing.
	const unsaved = useUnsavedGuard(form);
	const dirty = unsaved.dirty;
	/** Closing asks first when there is something to lose; a pristine modal just closes. */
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
	const busyReading = reading.isPending;
	const startUrl = `${origin}/sso/${slug}`;
	// What "Alethia's details for your IdP" holds, counted for its summary line: SAML's ACS URL and SP
	// entity ID, plus the metadata URL only where it differs from the entity ID (a provider registered
	// before #8363); OIDC's redirect URI. A stored provider adds its Start URL.
	const metadataUrl = providerId ? samlSpUrls(origin, providerId).metadataUrl : null;
	const entityShown = shownSpEntityId ?? metadataUrl;
	const samlValues = 2 + (entityShown !== null && metadataUrl !== null && entityShown !== metadataUrl ? 1 : 0);
	const spValueCount = (type === "saml" ? samlValues : 1) + (isEdit ? 1 : 0);

	const sections: FormSectionDef<SsoProviderInput>[] = [
		{
			id: "protocol",
			title: t("protocolTitle"),
			hint: t("protocolHint"),
			fields: ["type"],
			summary: (v) => (v.type === "saml" ? "SAML 2.0" : "OIDC") + (isEdit ? t("fixedOnceRegistered") : ""),
			body: (v) => (
				<div className="flex gap-2">
					{(["oidc", "saml"] as const).map((kind) => (
						<button
							key={kind}
							type="button"
							disabled={!canManage || isEdit}
							aria-pressed={v.type === kind}
							onClick={() => form.setValue("type", kind, { shouldValidate: true, shouldDirty: true })}
							className={cn(
								"flex-1 rounded-lg border px-3 py-2.5 text-left transition-colors",
								v.type === kind ? "border-border-strong bg-surface-muted" : "border-border hover:border-border-strong",
								// Fixed once registered: the chosen protocol stays at full strength, so it reads as the
								// answer; only the one it cannot become is dimmed — never the selected value.
								(isEdit || !canManage) && v.type !== kind && "opacity-50",
							)}
						>
							<div className="text-ui-md font-medium text-text-primary">{kind === "oidc" ? "OIDC" : "SAML 2.0"}</div>
							<div className="text-ui-xs text-text-tertiary">
								{kind === "oidc" ? t("oidcBlurb") : t("samlBlurb")}
							</div>
						</button>
					))}
				</div>
			),
		},
		{
			id: "provider",
			title: t("providerTitle"),
			hint: t("providerHint"),
			fields: isEdit ? ["domain"] : ["providerId", "domain"],
			summary: (v) => [v.providerId || provider?.providerId, v.domain].filter(Boolean).join(" · "),
			body: () => (
				<div className="space-y-3">
					{!isEdit ? (
						<Field
							label={t("providerId")}
							placeholder="okta"
							hint={t("providerIdHint")}
							error={errors.providerId?.message}
							disabled={!canManage}
							{...form.register("providerId")}
						/>
					) : !canManage ? (
						<ReadOnlyValue label={t("providerId")} value={provider.providerId} />
					) : null}
					<Field
						label={t("emailDomain")}
						placeholder="acme.com"
						hint={t("emailDomainHint")}
						error={errors.domain?.message}
						disabled={!canManage}
						{...form.register("domain")}
					/>
				</div>
			),
		},
		{
			id: "sp",
			title: t("spTitle"),
			hint: type === "saml" ? t("spHintSaml") : t("spHintOidc"),
			fields: [],
			complete: () => providerId !== "",
			summary: () => t("valuesToCopy", { count: spValueCount }),
			body: () => (
				<div className="space-y-3">
					{legacySpEntityId && !useStandard && (
						<div className="space-y-2 rounded-md border border-border-strong px-3 py-2.5 text-ui-sm text-text-secondary">
							<p className="font-medium text-text-primary">{t("legacyTitle")}</p>
							<p>{t("legacyBody")}</p>
							{/* Read-only: the fact above, and no button the viewer could never press. Why it cannot
							    move is written out, never left to a disabled button's tooltip. */}
							{!canManage ? null : provider.linkedAccounts > 0 ? (
								<p className="text-text-primary">
									{t("linkedLockout", { count: provider.linkedAccounts, provider: provider.providerId })}
								</p>
							) : (
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={() => form.setValue("useStandardSpEntityId", true, { shouldDirty: true })}
								>
									{t("useStandard")}
								</Button>
							)}
						</div>
					)}
					<div className="rounded-lg border border-border">
						{type === "saml" ? (
							<SamlSpRows
								origin={origin}
								providerId={providerId}
								spEntityId={shownSpEntityId}
								spEntityIdBadge={legacySpEntityId ? (useStandard ? t("badgeNew") : t("badgeStored")) : undefined}
							/>
						) : (
							<OidcSpRows origin={origin} providerId={providerId} />
						)}
						{/* A stored provider's SP-initiated sign-in link (org settings design 2026-12-31, Δ1). */}
						{isEdit ? <CopyRow label={t("startUrl")} hint={t("startUrlHint")} value={startUrl} /> : null}
					</div>
				</div>
			),
		},
		{
			id: "idp",
			title: t("idpTitle"),
			hint: type === "oidc" ? t("idpHintOidc") : t("idpHintSaml"),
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
							label={t("issuerUrl")}
							placeholder="https://acme.okta.com"
							hint={t("issuerHint")}
							error={errors.issuer?.message}
							disabled={!canManage}
							{...form.register("issuer")}
						/>
						<Field
							label={t("clientId")}
							placeholder="0oa1b2c3…"
							error={errors.clientId?.message}
							disabled={!canManage}
							{...form.register("clientId")}
						/>
						{canManage ? (
							<Field
								label={t("clientSecret")}
								type="password"
								placeholder={isEdit ? t("secretUnchanged") : "…"}
								hint={isEdit ? t("secretKeepHint") : t("secretNewHint")}
								error={errors.clientSecret?.message}
								{...form.register("clientSecret")}
							/>
						) : (
							// Write-only: the stored secret is never read back, to anyone.
							<ReadOnlyValue label={t("clientSecret")} value={t("secretStored")} plain />
						)}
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
			title: type === "saml" ? t("attributeMapping") : t("claimMapping"),
			hint: type === "saml" ? t("mappingHintSaml") : t("mappingHintOidc"),
			fields: [],
			complete: () => true,
			summary: (v) => [v.mappingEmail, v.mappingName].filter(Boolean).join(" · ") || t("defaults"),
			body: () => (
				<div className="grid gap-2 sm:grid-cols-2">
					<Field
						label={type === "saml" ? t("emailAttribute") : t("emailClaim")}
						placeholder={t("emailDefault")}
						emptyText={t("emailDefault")}
						{...form.register("mappingEmail")}
					/>
					<Field
						label={type === "saml" ? t("nameAttribute") : t("nameClaim")}
						placeholder={t("nameDefault")}
						emptyText={t("nameDefault")}
						{...form.register("mappingName")}
					/>
				</div>
			),
		},
		{
			id: "review",
			title: t("reviewTitle"),
			fields: [],
			terminal: true,
			// A read-only modal has nothing to submit, so nothing to review.
			hidden: () => !canManage,
			complete: () => true,
			summary: () => "",
			body: (v) => (
				<div className="space-y-1.5 text-ui-sm text-text-secondary">
					<Row k={t("protocolTitle")} v={v.type === "saml" ? "SAML 2.0" : "OIDC"} />
					<Row k={t("providerId")} v={providerId || "—"} />
					<Row k={t("emailDomain")} v={v.domain || "—"} />
					{v.type === "saml" ? (
						<>
							<Row
								k={t("spEntityIdOurs")}
								v={(isEdit ? shownSpEntityId : standardSpEntityId) ?? "—"}
							/>
							<Row k={t("idpEntityIdYours")} v={v.idpEntityId || "—"} />
							<Row
								k={t("certificate")}
								v={
									certSummary
										? t(certSummary.expired ? "reviewExpired" : "reviewValidUntil", {
												date: formatDate(certSummary.notAfter, "date", undefined, dateLocale),
											})
										: isEdit && provider.cert
											? t("reviewStored", {
													date: formatDate(provider.cert.notAfter, "date", undefined, dateLocale),
												})
											: "—"
								}
							/>
						</>
					) : (
						<Row k={t("issuerUrl")} v={v.issuer || "—"} />
					)}
					{!isEdit && (
						<p className="pt-1 text-ui-xs text-text-tertiary">
							{t("afterRegister", { domain: v.domain || t("theDomain") })}
						</p>
					)}
				</div>
			),
		},
	];

	return (
		<>
			<Dialog open={open} onOpenChange={requestOpenChange}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle className="text-ui-lg font-medium leading-snug">
							{isEdit ? (canManage ? t("editTitle") : t("readTitle")) : t("connectTitle")}
						</DialogTitle>
						<DialogDescription className="font-mono text-ui-sm text-text-secondary">
							{isEdit ? provider.providerId : t("connectDescription")}
						</DialogDescription>
					</DialogHeader>
					<FormProvider {...form}>
						<ReadOnlyContext.Provider value={!canManage}>
							<DialogBody>
								<AccordionForm
									// Read-only, nothing is filled in, so no section has a Continue: each is only opened.
									sections={canManage ? sections : sections.map((section) => ({ ...section, terminal: true }))}
									open={openSection}
									onOpenChange={setOpenSection}
								/>
							</DialogBody>
						</ReadOnlyContext.Provider>
						<DialogFooter className="sm:items-center">
							{/* The IdP plugin's refusal of the last save or registration, beside the button it
							    refused (2026-12-30, decision 4), in the problem tone. */}
							<FormRootError form={form} className="sm:mr-auto sm:max-w-[340px]" />
							<Button type="button" variant="outline" onClick={() => requestOpenChange(false)}>
								{canManage ? t("cancel") : t("close")}
							</Button>
							{/* A member who may not write reads and copies everything; there is nothing to save. */}
							{canManage && (
								<Button
									type="button"
									pending={saving}
									// An edit with nothing changed has nothing to save; a registration always does. A
									// metadata read in flight is about to change the values, so nothing is sent before it ends.
									disabled={busyReading || (isEdit && !dirty)}
									onClick={() => void form.handleSubmit(onSubmit)()}
								>
									{saving
										? isEdit
											? t("saving")
											: t("registering")
										: isEdit
											? t("saveChanges")
											: t("registerProvider")}
								</Button>
							)}
						</DialogFooter>
					</FormProvider>
				</DialogContent>
			</Dialog>
			<DiscardPrompt
				{...unsaved.prompt}
				title={t("discardTitle")}
				description={isEdit ? t("discardEdit") : t("discardNew")}
				confirmLabel={t("discardConfirm")}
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
	const t = useTranslations("access.sso.sheet");
	const dateLocale = dateLocaleFor(useLocale());
	const sourceLabels: Record<SamlIdpSource, string> = {
		url: t("sourceUrl"),
		file: t("sourceFile"),
		manual: t("sourceManual"),
	};
	/** A certificate's summary line: fingerprint and expiry, in the interface language. */
	const certificateLine = (cert: SamlCertificateSummary) =>
		t(cert.expired ? "certLineExpired" : "certLineValid", {
			fp: shortFingerprint(cert),
			date: formatDate(cert.notAfter, "date", undefined, dateLocale),
		});
	if (!canManage) {
		// Read-only: the three values as stored, as text; no source to choose and no certificate to paste.
		return (
			<div className="space-y-3">
				<Field label={t("idpEntityId")} {...form.register("idpEntityId")} />
				<Field label={t("idpSsoUrl")} {...form.register("entryPoint")} />
				<ReadOnlyValue
					label={t("idpCert")}
					value={storedCert ? `${storedCert.subject} · ${certificateLine(storedCert)}` : "—"}
				/>
			</div>
		);
	}
	return (
		<div className="space-y-3">
			<SegmentedControl
				label={t("sourceLabel")}
				options={SOURCES.map((value) => ({ value, label: sourceLabels[value] }))}
				value={source}
				onChange={(next) => form.setValue("idpSource", next)}
			/>

			{source === "url" && (
				<div className="space-y-1.5">
					<div className="flex items-end gap-2">
						<div className="flex-1">
							<Field
								label={t("idpMetadataUrl")}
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
							{reading ? t("reading") : t("read")}
						</Button>
					</div>
					{!errors.idpMetadataUrl && <p className="text-ui-xs text-text-tertiary">{t("hintMetadataUrl")}</p>}
				</div>
			)}

			{source === "file" && (
				<div className="space-y-1.5">
					<Label htmlFor={fileId} className="text-ui-xs text-text-tertiary">
						{t("idpMetadataFile")}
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
						<p className="text-ui-xs text-text-tertiary">{t("hintMetadataFile")}</p>
					)}
				</div>
			)}

			{metadata && source !== "manual" && (
				<div className="rounded-md border border-border px-3 py-2 text-ui-xs text-text-secondary">
					<p className="font-medium text-text-primary">{t("readJustNow")}</p>
					<p>{t("readJustNowBody")}</p>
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
						label={t("idpEntityId")}
						placeholder="http://www.okta.com/exk1a2b3c4d5e6f7g8h9"
						hint={t("hintEntityId")}
						error={errors.idpEntityId?.message}
						disabled={!canManage}
						{...form.register("idpEntityId")}
					/>
					<Field
						label={t("idpSsoUrl")}
						placeholder="https://acme.okta.com/app/…/sso/saml"
						hint={t("hintSsoUrl")}
						error={errors.entryPoint?.message}
						disabled={!canManage}
						{...form.register("entryPoint")}
					/>
					<div className="space-y-1.5">
						<Label htmlFor={certId} className="text-ui-xs text-text-tertiary">
							{t("idpCert")}
						</Label>
						{metadata && metadata.certificates.length > 1 && (
							<fieldset className="space-y-1">
								<legend className="text-ui-xs text-text-tertiary">
									{t("manyCerts", { count: metadata.certificates.length })}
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
								isEdit ? t("certUnchanged") : "-----BEGIN CERTIFICATE-----"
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
								{t("storedCert", { subject: storedCert.subject, line: certificateLine(storedCert) })}
							</p>
						) : (
							<p className="text-ui-xs text-text-tertiary">{t("hintCert")}</p>
						)}
					</div>
				</>
			)}
		</div>
	);
}

/**
 * A labelled value drawn as text at full strength: what a read-only modal shows in place of a field.
 * `plain` sets it in the body face rather than mono (a sentence, not a stored value).
 */
function ReadOnlyValue({ label, value, plain = false }: { label: string; value: string; plain?: boolean }) {
	return (
		<div className="space-y-1" data-slot="sso-read-only-value">
			<p className="text-ui-xs text-text-tertiary">{label}</p>
			<p className={cn("break-all text-ui-sm text-text-primary", !plain && "font-mono")}>{value || "—"}</p>
		</div>
	);
}

/** The value a registered field holds, drawn as text: a read-only modal's {@link Field}. */
function ReadOnlyField({ label, name, emptyText }: { label: string; name: keyof SsoProviderInput; emptyText?: string }) {
	const { control } = useFormContext<SsoProviderInput>();
	const value = useWatch({ control, name });
	const text = typeof value === "string" ? value : "";
	return <ReadOnlyValue label={label} value={text || emptyText || ""} />;
}

/**
 * A labelled input with an optional hint + error. Forwards RHF's register props. Inside a read-only
 * modal it draws the field's value as text instead (never a disabled input, which dims the value).
 */
function Field({
	label,
	hint,
	error,
	emptyText,
	...props
}: React.ComponentProps<typeof Input> & {
	label: string;
	hint?: string;
	error?: string;
	/** What a read-only modal shows for an empty value, e.g. "email (default)"; "—" otherwise. */
	emptyText?: string;
}) {
	const id = useId();
	const readOnly = useContext(ReadOnlyContext);
	const name = props.name;
	if (readOnly && name !== undefined && isProviderField(name)) {
		return <ReadOnlyField label={label} name={name} emptyText={emptyText} />;
	}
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

/** Whether `name` is one of the form's own fields — what a read-only field may read back. */
function isProviderField(name: string): name is keyof SsoProviderInput {
	return name in BLANK;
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
