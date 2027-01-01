"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Create or edit a classification dimension in a 680 modal (org settings design 2026-12-31,
// classification Δ1; rule S7: modals, never side sheets). Create offers an optional "start from a
// template" row that fills the fields and stages a set of values. Nothing is written until the
// primary button (then `createDimensionWithValues`). Edit changes the dimension only; its values are
// edited on the page.
//
// The save goes through `useActionMutation`: pending disables both buttons (the double-submit guard),
// a server field refusal (a key another dimension uses) lands under its field, anything else the server
// says lands above the footer, and every classification read is invalidated. The modal TRACKS DIRTY
// STATE: an edit with no change cannot be saved, and closing with unsaved changes asks first.
//
// Nothing here explains itself only in a tooltip: the key's rule and the "Several values" behaviour are
// written under their fields, and the key of an existing dimension is shown as text (it cannot change),
// so its value is never a faded disabled input.

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { cn } from "@repo/ui/utils";
import { X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { DimensionDTO } from "@/app/server/actions/classification/dimensions";
import {
	createDimension,
	createDimensionWithValues,
	type SeedValue,
	updateDimension,
} from "@/app/server/actions/classification/dimensions";
import { DiscardPrompt, useUnsavedGuard } from "@/components/confirm/use-unsaved-guard";
import { FormRootError } from "@/components/forms/form-root-error";
import { settingsControl, settingsControlSize, SettingsSelect } from "@/components/settings/settings-ui";
import type { ActionResult, FieldErrors } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ResourceKind } from "@/lib/db/schema/enums";
import { classificationReadKeys } from "@/lib/query/use-classification-query";
import { slugifyOrEmpty } from "@/lib/utils/slugify";
import { type DimensionInput, dimensionInputSchema } from "@/lib/validations/classification";
import { CLASSIFICATION_TEMPLATES, type ClassificationTemplate } from "./classification-templates";
import { resourceKindList, useKindWords } from "./resource-kind-labels";

/** The blank dimension a create starts from. */
const BLANK_DIMENSION: DimensionInput = {
	key: "",
	label: "",
	description: "",
	multi: false,
	applies_to: [],
	position: 0,
};

/** The form values a template seeds (its values are staged separately). */
function templateFormValues(t: ClassificationTemplate): DimensionInput {
	return { key: t.key, label: t.label, description: t.description, multi: t.multi, applies_to: [], position: 0 };
}

/** The fields the modal renders from. */
const WATCHED = ["multi", "applies_to", "label"] as const;

/** The fields that show a message of their own; every other server message goes to the root. */
const DIMENSION_FIELDS = ["key", "label", "description"] as const;

/** The "Applies to" choice: every kind (stored as an empty list), or only the kinds ticked. */
type Scope = "all" | "some";

/**
 * Rewrites the field keys of a template create's validation result into the form's own names.
 *
 * That action takes `{ dimension, values }`, so the server names its fields `dimension.key` and
 * `values.2.value`, keys no field of this form has. A `dimension.*` message is moved under the field
 * it is about, and a `values.N.*` message names the staged value it is about (`name`), so the root
 * error says which one to fix. Any other result passes through unchanged.
 */
function withFormFieldKeys<T>(
	result: ActionResult<T>,
	staged: readonly SeedValue[],
	name: (label: string | undefined, message: string) => string,
): ActionResult<T> {
	if (result.ok || result.error.kind !== "validation") return result;
	const fields: FieldErrors = {};
	for (const [key, messages] of Object.entries(result.error.fields)) {
		if (!messages) continue;
		const value = /^values\.(\d+)\./.exec(key);
		if (key.startsWith("dimension.")) {
			fields[key.slice("dimension.".length)] = messages;
		} else if (value) {
			const label = staged[Number(value[1])]?.label;
			fields[key] = messages.map((m) => name(label, m));
		} else {
			fields[key] = messages;
		}
	}
	return { ok: false, error: { ...result.error, fields } };
}

/** Whether two staged value lists hold the same values in the same order. */
function sameStaged(a: readonly SeedValue[], b: readonly SeedValue[]): boolean {
	return a.length === b.length && a.every((v, i) => v.value === b[i]?.value && v.label === b[i]?.label);
}

/** The editor's props. */
interface DimensionEditorDialogProps {
	/** The dimension to edit; absent to create one. */
	dimension?: DimensionDTO;
	/** A template to start from when opening in create mode (a blank-slate card). */
	initialTemplateKey?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

/** Create or edit a dimension. Controlled via `open` / `onOpenChange`. */
export function DimensionEditorDialog({ dimension, initialTemplateKey, open, onOpenChange }: DimensionEditorDialogProps) {
	const t = useTranslations("classification.editor");
	const tMulti = useTranslations("classification.multi");
	const kinds = useKindWords();
	const isEdit = Boolean(dimension);
	const [staged, setStaged] = useState<SeedValue[]>([]);
	const [templateKey, setTemplateKey] = useState<string | null>(null);
	const [addLabel, setAddLabel] = useState("");
	const [scope, setScope] = useState<Scope>("all");
	const ids = {
		label: useId(),
		key: useId(),
		keyHint: useId(),
		description: useId(),
		multi: useId(),
		multiHint: useId(),
		appliesError: useId(),
		addError: useId(),
	};

	const form = useForm<DimensionInput>({
		resolver: zodResolver(dimensionInputSchema),
		defaultValues: BLANK_DIMENSION,
	});

	/** Applies a template's fields and stages its values (create mode only). */
	const applyTemplate = (tpl: ClassificationTemplate) => {
		form.reset(templateFormValues(tpl));
		setStaged(tpl.values);
		setTemplateKey(tpl.key);
		setScope("all");
	};

	/** Deselects the active template, back to a blank form. */
	const clearTemplate = () => {
		form.reset(BLANK_DIMENSION);
		setStaged([]);
		setTemplateKey(null);
		setScope("all");
	};

	// Reset when (re)opening, or when what the modal was opened for changes while it is open. The
	// modal's own state is reset during render, against the props it was last reset for; the form is an
	// external store, so its reset stays in an effect. Keyed by the dimension's ID, not the object: a
	// refetch that hands the open modal a new object for the same row must not wipe what is being typed.
	const openTemplate =
		!dimension && initialTemplateKey ? CLASSIFICATION_TEMPLATES.find((x) => x.key === initialTemplateKey) : undefined;
	const dimensionId = dimension?.id;
	const [resetFor, setResetFor] = useState<{ dimensionId?: string; templateKey?: string } | null>(null);
	if (!open && resetFor !== null) setResetFor(null);
	if (open && (resetFor === null || resetFor.dimensionId !== dimensionId || resetFor.templateKey !== initialTemplateKey)) {
		setResetFor({ dimensionId, templateKey: initialTemplateKey });
		setStaged(openTemplate ? openTemplate.values : []);
		setTemplateKey(openTemplate ? openTemplate.key : null);
		setAddLabel("");
		setScope(dimension && dimension.appliesTo.length > 0 ? "some" : "all");
	}
	useEffect(() => {
		if (!open) return;
		if (dimension) {
			form.reset({
				key: dimension.key,
				label: dimension.label,
				description: dimension.description ?? "",
				multi: dimension.multi,
				applies_to: dimension.appliesTo,
				position: dimension.position,
			});
		} else if (openTemplate) {
			form.reset(templateFormValues(openTemplate));
		} else {
			form.reset(BLANK_DIMENSION);
		}
		// Keyed like the state reset above: by the dimension's ID. `openTemplate` is derived from
		// `initialTemplateKey`, and `form` is stable for the modal's life.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, dimensionId, initialTemplateKey]);

	const [multi, watchedAppliesTo, watchedLabel] = useWatch({ control: form.control, name: WATCHED });
	const appliesTo = watchedAppliesTo ?? [];
	// "Only some kinds" with none ticked would be stored as an empty list, which MEANS all kinds: the
	// form refuses it instead of saving the opposite of what the person chose.
	const scopeIncomplete = scope === "some" && appliesTo.length === 0;

	/** Ticks or unticks one kind. */
	const toggleKind = (kind: ResourceKind, on: boolean) => {
		const next = new Set(appliesTo);
		if (on) next.add(kind);
		else next.delete(kind);
		form.setValue("applies_to", [...next], { shouldDirty: true });
	};

	/** Switches "Applies to" between every kind and a chosen few. */
	const changeScope = (next: string) => {
		if (next !== "all" && next !== "some") return;
		setScope(next);
		if (next === "all") form.setValue("applies_to", [], { shouldDirty: true });
	};

	// Why the typed value was not staged; cleared as soon as the text changes.
	const [addError, setAddError] = useState<string | null>(null);
	/** Stages the typed value (create mode). */
	const addStaged = () => {
		const label = addLabel.trim();
		if (!label) return;
		const value = slugifyOrEmpty(label);
		// A label with no letter or digit ("!!!") has no slug, and a value without one is refused on
		// save: say so beside the box instead of staging a value that cannot be saved.
		if (!value) {
			setAddError(t("noSlug"));
			return;
		}
		if (!staged.some((s) => s.value === value)) setStaged((s) => [...s, { value, label }]);
		setAddLabel("");
	};

	/** The edit, the template create (dimension + staged values) or the plain create. */
	async function saveDimension(data: DimensionInput): Promise<ActionResult<unknown>> {
		const input = { ...data, applies_to: scope === "all" ? [] : data.applies_to };
		if (dimension) return updateDimension({ ...input, id: dimension.id });
		if (staged.length > 0) {
			return withFormFieldKeys(await createDimensionWithValues({ dimension: input, values: staged }), staged, (label, message) =>
				label ? t("stagedValue", { label, message }) : message,
			);
		}
		return createDimension(input);
	}

	const save = useActionMutation(saveDimension, {
		invalidates: classificationReadKeys(),
		outcome: { on: "screen" }, // the dimension and its values appear in the rail
		form: { instance: form, fields: DIMENSION_FIELDS },
		onSuccess: () => {
			form.reset(form.getValues());
			onOpenChange(false);
		},
	});

	/** Submits the form, once. */
	const onSubmit = (data: DimensionInput) => {
		if (save.isPending || scopeIncomplete) return;
		save.mutate(data);
	};

	// The modal's own state counts as much as the form's: a template picked (whose fields the form was
	// RESET to, so the form alone reads pristine), values staged or removed, and the scope changed are
	// work that closing would drop just the same.
	const initialScope: Scope = dimension && dimension.appliesTo.length > 0 ? "some" : "all";
	const stagedChanged =
		templateKey !== (openTemplate?.key ?? null) ||
		!sameStaged(staged, openTemplate?.values ?? []) ||
		scope !== initialScope;
	const unsaved = useUnsavedGuard(form.formState.isDirty || stagedChanged);
	const dirty = unsaved.dirty;
	/** Closing asks first when there is something to lose; a pristine modal just closes. */
	function requestOpenChange(next: boolean) {
		if (!next && save.isPending) return;
		if (!next && dirty) {
			unsaved.guard(() => {
				form.reset();
				onOpenChange(false);
			});
			return;
		}
		onOpenChange(next);
	}

	const submitting = save.isPending;
	const errors = form.formState.errors;
	const submitLabel = !submitting
		? isEdit
			? t("save")
			: t("create")
		: isEdit
			? t("updating")
			: staged.length > 0
				? t("creatingWithValues")
				: t("creating");
	const labelField = form.register("label");

	return (
		<>
			<Dialog open={open} onOpenChange={requestOpenChange}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle className="text-ui-lg font-medium leading-snug">
							{isEdit ? t("titleEdit") : t("titleNew")}
						</DialogTitle>
						<DialogDescription className="text-ui-sm text-text-secondary">{t("description")}</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<form
							id="classification-dimension-editor"
							noValidate
							onSubmit={form.handleSubmit(onSubmit)}
							className="grid gap-5"
						>
							{!isEdit && (
								<div className="grid gap-1.5">
									<span className="text-ui-sm font-medium text-text-primary" aria-hidden>
										{t("templates")}
									</span>
									{/* Named as a group: a template and a kind can share a word ("Environment"). */}
									<div role="group" aria-label={t("templates")} className="flex flex-wrap gap-1.5">
										{CLASSIFICATION_TEMPLATES.map((tpl) => {
											const on = templateKey === tpl.key;
											return (
												<Button
													key={tpl.key}
													type="button"
													size="sm"
													variant={on ? "secondary" : "outline"}
													aria-pressed={on}
													className={cn(on && "border border-ring")}
													onClick={() => (on ? clearTemplate() : applyTemplate(tpl))}
												>
													{tpl.label}
												</Button>
											);
										})}
									</div>
								</div>
							)}

							<div className="grid gap-3 sm:grid-cols-2">
								<div className="grid content-start gap-1.5">
									<label htmlFor={ids.label} className="text-ui-sm font-medium text-text-primary">
										{t("label")}
									</label>
									<input
										id={ids.label}
										autoFocus
										autoComplete="off"
										placeholder={t("labelPlaceholder")}
										className={cn(settingsControl, settingsControlSize)}
										aria-invalid={errors.label ? true : undefined}
										{...labelField}
										onChange={(e) => {
											void labelField.onChange(e);
											if (!isEdit && !form.formState.dirtyFields.key) {
												form.setValue("key", slugifyOrEmpty(e.target.value));
											}
										}}
									/>
									{errors.label?.message && (
										<p role="alert" className="m-0 text-ui-sm text-destructive">
											{errors.label.message}
										</p>
									)}
								</div>
								<div className="grid content-start gap-1.5">
									{isEdit ? (
										<>
											<span id={ids.key} className="text-ui-sm font-medium text-text-primary">
												{t("key")}
											</span>
											{/* Shown as text: it cannot change, and a disabled input would fade the value. */}
											<span
												className={cn(
													settingsControlSize,
													"flex items-center rounded-sm border border-border font-mono text-ui-md text-text-primary",
												)}
											>
												{dimension?.key}
											</span>
										</>
									) : (
										<>
											<label htmlFor={ids.key} className="text-ui-sm font-medium text-text-primary">
												{t("key")}
											</label>
											<input
												id={ids.key}
												autoComplete="off"
												spellCheck={false}
												placeholder={t("keyPlaceholder")}
												className={cn(settingsControl, settingsControlSize, "font-mono")}
												aria-invalid={errors.key ? true : undefined}
												aria-describedby={ids.keyHint}
												{...form.register("key")}
											/>
										</>
									)}
									<p id={ids.keyHint} className="m-0 text-ui-sm text-text-tertiary">
										{t("keyHint")}
									</p>
									{errors.key?.message && (
										<p role="alert" className="m-0 text-ui-sm text-destructive">
											{errors.key.message}
										</p>
									)}
								</div>
							</div>

							<div className="grid gap-1.5">
								<label htmlFor={ids.description} className="text-ui-sm font-medium text-text-primary">
									{t("descriptionField")}
								</label>
								<textarea
									id={ids.description}
									rows={2}
									placeholder={t("descriptionPlaceholder")}
									className={cn(settingsControl, "min-h-16 px-3 py-2")}
									aria-invalid={errors.description ? true : undefined}
									{...form.register("description")}
								/>
								{errors.description?.message && (
									<p role="alert" className="m-0 text-ui-sm text-destructive">
										{errors.description.message}
									</p>
								)}
							</div>

							<div className="grid gap-2">
								<span aria-hidden className="text-ui-sm font-medium text-text-primary">
									{t("appliesTo")}
								</span>
								<SettingsSelect
									aria-label={t("appliesTo")}
									value={scope}
									onChange={changeScope}
									options={[
										{ value: "all", label: t("appliesAll") },
										{ value: "some", label: t("appliesSome") },
									]}
								/>
								{scope === "some" && (
									<fieldset
										className="m-0 grid gap-2 border-0 p-0 sm:grid-cols-2"
										aria-describedby={scopeIncomplete ? ids.appliesError : undefined}
									>
										<legend className="sr-only">{t("kindsLabel")}</legend>
										{resourceKindList().map((kind) => (
											<label key={kind} className="flex cursor-pointer items-center gap-2 text-ui-md text-text-primary">
												<Checkbox
													checked={appliesTo.includes(kind)}
													onCheckedChange={(next) => toggleKind(kind, next === true)}
												/>
												{kinds.name(kind)}
											</label>
										))}
									</fieldset>
								)}
								{scopeIncomplete && (
									<p id={ids.appliesError} role="alert" className="m-0 text-ui-sm text-destructive">
										{t("appliesPick")}
									</p>
								)}
							</div>

							<label className="flex cursor-pointer items-start gap-2.5">
								<Checkbox
									className="mt-0.5"
									checked={Boolean(multi)}
									aria-labelledby={ids.multi}
									aria-describedby={ids.multiHint}
									onCheckedChange={(next) => form.setValue("multi", next === true, { shouldDirty: true })}
								/>
								<span className="grid gap-0.5">
									<span id={ids.multi} className="text-ui-md text-text-primary">
										{tMulti("title")}
									</span>
									<span id={ids.multiHint} className="text-ui-sm text-text-tertiary">
										{multi ? tMulti("on") : tMulti("off")}
									</span>
								</span>
							</label>

							{!isEdit && (
								<div className="grid gap-2">
									<span className="text-ui-sm font-medium text-text-primary">{t("values")}</span>
									{staged.length > 0 && (
										<ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
											{staged.map((v) => (
												<li
													key={v.value}
													className="inline-flex h-7 items-center gap-1.5 rounded-sm border border-border-strong pl-2 pr-1 text-ui-sm text-text-primary"
												>
													{v.label}
													<button
														type="button"
														aria-label={t("removeValue", { label: v.label })}
														onClick={() => setStaged((s) => s.filter((x) => x.value !== v.value))}
														className="grid size-5 place-items-center rounded-sm text-text-secondary hover:bg-surface-muted hover:text-text-primary"
													>
														<X className="size-3" aria-hidden />
													</button>
												</li>
											))}
										</ul>
									)}
									<div className="flex items-center gap-2">
										<input
											aria-label={t("valuesAddLabel")}
											value={addLabel}
											autoComplete="off"
											aria-invalid={addError ? true : undefined}
											aria-describedby={addError ? ids.addError : undefined}
											onChange={(e) => {
												setAddLabel(e.target.value);
												setAddError(null);
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter") {
													e.preventDefault();
													addStaged();
												}
											}}
											placeholder={t("valuesAdd")}
											className={cn(settingsControl, settingsControlSize)}
										/>
										<Button type="button" variant="outline" disabled={!addLabel.trim()} onClick={addStaged}>
											{t("valuesAddButton")}
										</Button>
									</div>
									{addError && (
										<p id={ids.addError} role="alert" className="m-0 text-ui-sm text-destructive">
											{addError}
										</p>
									)}
									<p className="m-0 text-ui-sm text-text-tertiary">{t("valuesLater")}</p>
								</div>
							)}
						</form>
					</DialogBody>
					<DialogFooter className="flex-col gap-3 sm:flex-col group-data-[framed]/dialog:items-stretch">
						{/* What the server said about no field the modal renders: a staged value, the form as a
						    whole. Beside the button that was pressed, so a save never fails silently. */}
						<FormRootError form={form} />
						<div className="flex justify-end gap-2">
							<Button type="button" variant="outline" onClick={() => requestOpenChange(false)} disabled={submitting}>
								{t("cancel")}
							</Button>
							{/* An edit with nothing changed has nothing to save; a create always does. */}
							<Button
								type="submit"
								form="classification-dimension-editor"
								pending={submitting}
								disabled={!watchedLabel || scopeIncomplete || (isEdit && !dirty)}
							>
								{submitLabel}
							</Button>
						</div>
					</DialogFooter>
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
