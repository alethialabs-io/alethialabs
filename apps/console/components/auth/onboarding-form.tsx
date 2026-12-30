"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Post-signup onboarding (/onboarding): one question (first-run design 2026-12-29, `onboarding.html`).
//
//   - The name, prefilled with the org sign-up provisioned (`firstOrgName`: the company from a work
//     address, the person's name from a personal one) and focused.
//   - The address, `alethialabs.io/<slug>`, on one line with Edit. Edit turns it into a field with a
//     fixed prefix. An address someone else holds offers a free one in one click.
//   - The terms box, worded by `terms-acceptance-copy.ts`.
//   - Continue.
//
// Every org starts on Hobby; the plan and the payer facts are asked at purchase time instead. One
// submit, one server call (`finishOnboarding`): it decides on the server where setup stands, records
// the acceptance, names the org and marks setup complete. On success it goes to `/{slug}/~/new` (or
// the `next` it was given), replacing this page in history so Back does not return to a finished form.

import { Fragment, type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Controller, type UseFormReturn, useFormState, useWatch } from "react-hook-form";
import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { Input } from "@repo/ui/input";
import { WizardFormError, WizardRestoredNotice } from "@repo/ui/wizard";
import {
	type FinishOnboardingInput,
	finishOnboarding,
	suggestOrgSlug,
} from "@/app/server/actions/onboarding";
import {
	ONBOARDING_SCHEMA_MESSAGES,
	type OnboardingOutput,
	type OnboardingValues,
	onboardingWizard,
} from "@/app/(public)/onboarding/onboarding.wizard";
import { FormRootError } from "@/components/forms/form-root-error";
import {
	type AcceptanceDocument,
	type CopySegment,
	checkboxLabel,
	noticeLine,
	requiredMessage,
} from "@/components/legal/terms-acceptance-copy";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { ROOT_SERVER_ERROR } from "@/lib/actions/form-errors";
import { track } from "@/lib/analytics/track";
import type { PrimaryOrg } from "@/lib/auth/onboarding";
import { orgHost } from "@/lib/org-url";
import { finishSlugDraft, slugifyDraft, slugifyOrEmpty } from "@/lib/utils/slugify";
import type { WizardEnvironment, WizardLocation } from "@/lib/wizard/types";
import { useWizardEngine } from "@/lib/wizard/use-wizard";
import { useWizardRestoredWords } from "@/components/i18n/primitive-words";

/** Props of {@link OnboardingForm}; every default is the page's server-side answer. */
export interface OnboardingFormProps {
	/** The primary organization sign-up provisioned, configured in place. */
	org: PrimaryOrg;
	/** The signed-in person's id, which keys the tab draft. */
	viewerId: string;
	/** The documents awaiting acceptance at their current version; empty when nothing is pending. */
	terms: readonly AcceptanceDocument[];
	/** Where to go once setup is finished, when the person arrived with a `next`; else `/{slug}/~/new`. */
	destination: string | null;
}

/**
 * The page holds nothing in the URL: onboarding is one step, so the engine's step param has nowhere
 * to go, and a finished setup has nothing there to clear.
 */
const NO_URL: WizardLocation = {
	read: () => null,
	push: () => undefined,
	replace: () => undefined,
	leave: () => undefined,
};

/** A key of `onboarding.form.errors`: one sentence the submit schema can refuse with. */
type SchemaMessageKey = keyof typeof ONBOARDING_SCHEMA_MESSAGES;

/** Every schema sentence's key, so the English sentence can be looked up back to its key. */
const SCHEMA_MESSAGE_KEYS = [
	"nameRequired",
	"slugTooLong",
	"slugInvalidFormat",
] as const satisfies readonly SchemaMessageKey[];

/** The English schema sentence → its catalogue key. A sentence not in it is shown as given. */
const SCHEMA_MESSAGE_KEY_BY_TEXT: ReadonlyMap<string, SchemaMessageKey> = new Map(
	SCHEMA_MESSAGE_KEYS.map((key): [string, SchemaMessageKey] => [ONBOARDING_SCHEMA_MESSAGES[key], key]),
);

/** Builds what `finishOnboarding` takes from the parsed values: the finished slug and the documents the box named. */
export function onboardingSubmission(
	values: OnboardingOutput,
	terms: readonly AcceptanceDocument[],
	clientTimestamp: string,
): FinishOnboardingInput {
	return {
		name: values.name.trim(),
		slug: finishSlugDraft(values.slug),
		acceptedDocuments:
			values.acceptTerms && terms.length > 0 ? terms.map((d) => ({ id: d.id, version: d.version })) : [],
		clientTimestamp,
	};
}

/** The /onboarding card: the name, the address, the terms box and Continue. */
export function OnboardingForm({ org, viewerId, terms, destination }: OnboardingFormProps) {
	const router = useRouter();
	const t = useTranslations("onboarding.form");
	const restoredWords = useWizardRestoredWords();
	// The engine calls this once every field passes; it points at the mutation after each render.
	const send = useRef<(values: OnboardingOutput) => void>(() => undefined);
	const env: WizardEnvironment = { location: NO_URL, viewerId };
	const wizard = useWizardEngine<OnboardingValues, OnboardingOutput>(
		onboardingWizard,
		{
			defaultValues: {
				name: org.name,
				slug: org.slug,
				acceptTerms: false,
				termsRequired: terms.length > 0,
			},
			scope: org.id,
			onSubmit: (values) => send.current(values),
		},
		env,
	);
	const { form } = wizard;
	const { errors } = useFormState({ control: form.control });
	// Watched, not read: the address line follows the name as it is typed.
	const typedName = useWatch({ control: form.control, name: "name" });
	const slug = useWatch({ control: form.control, name: "slug" });
	const [editing, setEditing] = useState(false);
	// A free address to offer when the one typed is held by another organization.
	const [suggestion, setSuggestion] = useState<{ taken: string; free: string } | null>(null);
	// The address field opens by itself when the address is what failed (on submit, and on a server
	// refusal), so the sentence and the field it is about are on screen together — and stays open
	// while the person fixes it.
	const addressOpen = editing || Boolean(errors.slug);

	const finish = useActionMutation(finishOnboarding, {
		outcome: { on: "screen" },
		invalidates: [],
		form: {
			target: {
				applyFieldErrors: (fields, summary) => {
					if (fields.slug?.[0]) {
						setEditing(true);
						const typed = finishSlugDraft(form.getValues("slug"));
						void suggestOrgSlug({ slug: typed }).then((answer) => {
							if (answer.taken && answer.suggestion) setSuggestion({ taken: typed, free: answer.suggestion });
						});
					}
					wizard.applyFieldErrors(fields, summary);
				},
			},
		},
		// A refusal that is about no field is shown above the button, where the person decides what next.
		onRefusal: (error) => form.setError(ROOT_SERVER_ERROR, { type: "server", message: error.message }),
		onSuccess: (data, variables) => {
			wizard.complete();
			track("org_created", { plan: "community" });
			router.replace(destination ?? `/${data.slug || variables.slug}/~/new`);
		},
	});

	useEffect(() => {
		send.current = (parsed) => finish.submit(onboardingSubmission(parsed, terms, new Date().toISOString()));
	});

	const pending = finish.isPending || finish.isSuccess;
	const host = orgHost();

	/** Enter or the button: validates every field, then finishes setup once. */
	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		void wizard.submit().then(() => {
			if (form.getFieldState("slug").error) setEditing(true);
		});
	}

	/** Puts the offered free address in the field and clears the refusal it answers. */
	function takeSuggestion(free: string) {
		form.setValue("slug", free, { shouldDirty: true });
		form.clearErrors("slug");
		setSuggestion(null);
	}

	return (
		<form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
			{wizard.restored ? <WizardRestoredNotice {...restoredWords} onStartOver={wizard.discard} /> : null}

			<div className="flex flex-col gap-1.5">
				<label htmlFor="org-name" className="text-ui-sm font-medium text-text-primary">
					{t("orgName")}
				</label>
				<Controller
					control={form.control}
					name="name"
					render={({ field }) => (
						<Input
							id="org-name"
							ref={field.ref}
							value={field.value}
							autoComplete="organization"
							// The one question on the page, prefilled: focused so Enter accepts it.
							autoFocus
							disabled={pending}
							aria-invalid={Boolean(errors.name)}
							aria-describedby={errors.name ? "org-name-error" : undefined}
							onBlur={field.onBlur}
							onChange={(e) => {
								field.onChange(e.target.value);
								// The address follows the name until the person edits the address itself.
								if (!form.getFieldState("slug").isDirty) form.setValue("slug", slugifyOrEmpty(e.target.value));
							}}
						/>
					)}
				/>
				<FieldError id="org-name-error" message={errors.name?.message} />
			</div>

			{addressOpen ? (
				<div className="flex flex-col gap-1.5">
					<label htmlFor="org-slug" className="text-ui-sm font-medium text-text-primary">
						{t("address")}
					</label>
					<div className="flex h-9 items-stretch overflow-hidden rounded-md border border-input focus-within:ring-2 focus-within:ring-ring">
						<span className="flex items-center whitespace-nowrap border-r border-input bg-surface-sunken pr-1 pl-3 font-mono text-ui-sm text-text-tertiary">
							{host}/
						</span>
						<Controller
							control={form.control}
							name="slug"
							render={({ field }) => (
								<input
									id="org-slug"
									ref={field.ref}
									aria-invalid={Boolean(errors.slug)}
									aria-describedby={errors.slug ? "org-slug-error" : "org-slug-hint"}
									className="h-full min-w-0 flex-1 border-0 bg-transparent px-2 font-mono text-ui-sm text-text-primary outline-none"
									value={field.value}
									autoComplete="off"
									disabled={pending}
									// A draft, so a hyphen can be typed (#5453); the trailing one is trimmed on blur and submit.
									onChange={(e) => {
										setSuggestion(null);
										form.setValue("slug", slugifyDraft(e.target.value), { shouldDirty: true });
									}}
									onBlur={() => {
										form.setValue("slug", finishSlugDraft(field.value), { shouldDirty: true });
										field.onBlur();
									}}
								/>
							)}
						/>
					</div>
					{errors.slug && suggestion ? (
						<p id="org-slug-error" role="alert" className="text-ui-sm text-destructive">
							{errors.slug.message}{" "}
							<button
								type="button"
								// Keeps focus in the field: its blur would re-validate and take this button away
								// between the press and the click.
								onMouseDown={(e) => e.preventDefault()}
								onClick={() => takeSuggestion(suggestion.free)}
								className="font-medium text-text-primary underline underline-offset-4"
							>
								{t("useSuggestion", { slug: suggestion.free })}
							</button>
						</p>
					) : errors.slug ? (
						<FieldError id="org-slug-error" message={errors.slug.message} />
					) : (
						<p id="org-slug-hint" className="text-ui-sm text-text-tertiary">
							{t("addressHint")}
						</p>
					)}
				</div>
			) : (
				<div className="flex items-center justify-between gap-3 font-mono text-ui-sm text-text-tertiary">
					<span className="min-w-0 truncate">
						{host}/<span className="text-text-secondary">{slug || "org"}</span>
					</span>
					<button
						type="button"
						onClick={() => setEditing(true)}
						disabled={pending}
						className="shrink-0 font-sans text-ui-xs text-text-primary underline underline-offset-4"
					>
						{t("editAddress")}
					</button>
				</div>
			)}

			{terms.length > 0 ? <TermsBox form={form} documents={terms} disabled={pending} /> : null}

			<div className="flex flex-col gap-3">
				<FormRootError form={form} />
				<WizardFormError message={wizard.formError} />
				<Button type="submit" pending={pending} className="w-full">
					{pending ? t("creating", { name: typedName.trim() || org.name }) : t("continue")}
				</Button>
			</div>
		</form>
	);
}

/** The form instance the terms box writes to. */
type OnboardingFormInstance = UseFormReturn<OnboardingValues, unknown, OnboardingOutput>;

/**
 * A field's message, or nothing. Announced as an alert when it appears. A sentence from the submit
 * schema (the address rules included) is shown in the interface language; a server refusal arrives
 * already translated and is shown as given.
 */
function FieldError({ id, message }: { id: string; message: string | undefined }) {
	const t = useTranslations("onboarding.form.errors");
	if (!message) return null;
	const key = SCHEMA_MESSAGE_KEY_BY_TEXT.get(message);
	return (
		<p id={id} role="alert" className="text-ui-sm text-destructive">
			{key ? t(key) : message}
		</p>
	);
}

/**
 * Renders copy segments: plain text, or a link to a legal page that opens in a new tab. Text is a bare
 * text node, never a wrapping element: the box's accessible name is computed from this label, and a
 * wrapper per run drops the spaces at each run's edge ("theTerms of Service(version …)").
 */
function Segments({ segments }: { segments: readonly CopySegment[] }) {
	return (
		<>
			{segments.map((segment, i) =>
				segment.kind === "link" ? (
					<a
						key={`${segment.documentId}-${i}`}
						href={segment.href}
						target="_blank"
						rel="noopener noreferrer"
						className="underline underline-offset-4 hover:text-text-primary"
					>
						{segment.text}
					</a>
				) : (
					<Fragment key={`text-${i}`}>{segment.text}</Fragment>
				),
			)}
		</>
	);
}

/**
 * The terms acceptance, inline: one UNTICKED box whose label names each document with its link and
 * its sealed version — the record names that version, and an acceptance of "the Terms" without one is
 * evidence of nothing — and the Privacy notice linked beside it, which is a notice and not something
 * accepted. The wording is the copy module's; this only draws it. The record is written by
 * `finishOnboarding` on the server, which names the same locale.
 */
function TermsBox({
	form,
	documents,
	disabled,
}: {
	form: OnboardingFormInstance;
	documents: readonly AcceptanceDocument[];
	disabled: boolean;
}) {
	const { errors } = useFormState({ control: form.control });
	const locale = useLocale();
	const labelId = useId();
	// The schema's fallback names the Terms in general; the copy module names exactly the documents
	// this box covers, in the box's language, so its sentence is what is shown.
	const message = errors.acceptTerms ? requiredMessage(documents, locale) : undefined;
	const notice = noticeLine(undefined, locale);
	return (
		<div className="flex flex-col gap-1.5">
			<label className="flex cursor-pointer items-start gap-2.5 text-ui-sm leading-relaxed text-text-secondary">
				<Controller
					control={form.control}
					name="acceptTerms"
					render={({ field }) => (
						<Checkbox
							ref={field.ref}
							checked={field.value}
							onCheckedChange={(next) => field.onChange(next === true)}
							disabled={disabled}
							aria-labelledby={labelId}
							aria-invalid={Boolean(errors.acceptTerms)}
							aria-describedby={message ? "accept-terms-error" : undefined}
							className="mt-0.5"
						/>
					)}
				/>
				<span>
					<span id={labelId}>
						<Segments segments={checkboxLabel(documents, undefined, locale)} />
					</span>
					{notice.length > 0 ? (
						<>
							{" "}
							<Segments segments={notice} />
						</>
					) : null}
				</span>
			</label>
			<div className="pl-6">
				<FieldError id="accept-terms-error" message={message} />
			</div>
		</div>
	);
}
