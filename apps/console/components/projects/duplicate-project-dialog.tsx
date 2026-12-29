"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Cross-cloud "Quick Duplicate" dialog. Copies a project's design onto another cloud, translating
// every provider-specific value (region, instance types, DB engines, cache nodes, …) via
// `convertProjectConfig` server-side and surfacing the conversion notes. The new project is created
// in DRAFT so nothing is deployed until the user reviews it on its Architecture page.
//
// THE NAME IS A FIELD, not a derivation the user only finds out about afterwards (#4162). It is
// pre-filled with what the server would have derived — `${source} (${target})`, de-duplicated — so
// the common case is still pick-account, pick-region, click. The field exists because that
// derivation can produce a name no project may carry: the suffix is 6–10 characters against
// `PROJECT_NAME_MAX_LENGTH` (100), a bound `createProject` has ENFORCED since #4738, so a project
// whose own name is 95 characters (91 onto Alibaba) had become impossible to duplicate at all and
// the dialog offered nothing to fix it with.

import { useTranslations } from "next-intl";
import {
	ArrowRight,
	CircleAlert,
	CircleX,
	Info,
} from "lucide-react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { getProvider, isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { tryDuplicateProjectForProvider } from "@/app/server/actions/projects";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { FormRootError } from "@/components/forms/form-root-error";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import type { ConversionWarning } from "@/lib/cloud-providers";
import { groupRegions, REGION_LABELS } from "@/lib/cloud-providers";
import {
	type CloudProviderMeta,
	type CloudProviderSlug,
	PROVIDERS,
} from "@/lib/cloud-providers/generated/catalog";
import { errorDigest } from "@/lib/errors";
import { globalHref, projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import type { DuplicateCategory } from "@/lib/rpc/procedures/projects";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { refineProjectName } from "@/lib/validations/project-name-rule";
import { PROJECT_NAME_MAX_LENGTH } from "@/lib/validations/project-form.schema";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { ScrollArea } from "@repo/ui/scroll-area";
import { Skeleton } from "@repo/ui/skeleton";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";
import { Separator } from "@repo/ui/separator";
import { cn } from "@repo/ui/utils";

/**
 * The form's shape. SHAPE ONLY — nothing here asks whether the org already holds the name.
 *
 * The three `projectName` rules are the schema's three, written the way `updateProjectName` and the
 * Configure screen already write them: the predicate is `hasLetterOrDigit` itself and the bound is
 * `PROJECT_NAME_MAX_LENGTH` interpolated, so widening the rule in
 * `lib/validations/project-form.schema.ts` moves this with it rather than leaving a second opinion
 * behind. `createProject` re-asks all three server-side (#4738); these answer without a round trip.
 *
 * UNIQUENESS IS DELIBERATELY ABSENT. The org's taken names are a server-side read, the winner of a
 * race is decided by `projects_org_id_project_name_key` and not by anything the client saw, and the
 * slug is derived and de-duplicated independently of the display name. A client-side uniqueness
 * check would therefore be a second source of truth that drifts within one open dialog — so the
 * refusal comes back from the action as a value and is attached to this field by `setError`.
 */
const duplicateFormSchema = (t: DuplicateT) =>
	z.object({
		projectName: z
			.string()
			.normalize("NFC")
			.trim()
			.min(1, t("errors.nameRequired"))
			.max(PROJECT_NAME_MAX_LENGTH, t("errors.nameTooLong", { max: PROJECT_NAME_MAX_LENGTH }))
			.superRefine(refineProjectName({ invisible: t("errors.nameInvisible"), noAddress: t("errors.nameNeedsAlnum") })),
		cloudIdentityId: z.string().min(1, t("errors.selectAccount")),
		region: z.string().min(1, t("errors.selectRegion")),
	});

/** The dialog's translator (`projects.duplicate`). */
type DuplicateT = ReturnType<typeof useTranslations<"projects.duplicate">>;

type DuplicateFormValues = z.infer<ReturnType<typeof duplicateFormSchema>>;

/** The empty form every open starts from. */
const BLANK_DUPLICATE: DuplicateFormValues = { projectName: "", cloudIdentityId: "", region: "" };

/**
 * The fields a server message can be shown beside. A message for any other key is shown above the
 * buttons (`FormRootError`), so nothing the server says is dropped.
 */
const SERVER_FIELDS = ["projectName"] as const;

/** The fields the dialog renders from. */
const WATCHED = ["cloudIdentityId", "region"] as const;

/** Maps a design category to its label + the provider-metadata field naming that cloud's service. */
const CATEGORY_SERVICE: Record<DuplicateCategory, keyof CloudProviderMeta> = {
	network: "networkName",
	cluster: "clusterService",
	dns: "dnsService",
	databases: "dbService",
	caches: "cacheService",
	nosql: "nosqlService",
	queues: "queueService",
	topics: "topicService",
	secrets: "secretsService",
};

/** Grayscale severity treatment — icon + mono label (`projects.duplicate.severity`), `destructive` reserved for hard errors. */
const SEVERITY_META = {
	error: { icon: CircleX, tone: "text-destructive" },
	warning: { icon: CircleAlert, tone: "text-foreground" },
	info: { icon: Info, tone: "text-muted-foreground" },
} as const;

interface DuplicateResult {
	newProjectSlug: string;
	warnings: ConversionWarning[];
}

/** What the duplicate mutation is handed: the source project and the submitted form. */
interface DuplicateVariables {
	sourceProjectId: string;
	values: DuplicateFormValues;
}

/**
 * `tryDuplicateProjectForProvider` in the mutation contract's shape (ADR 0005 D4). Its refusals are
 * sentences about the NAME (taken, or no schema accepts it), shown beside the name field, or about
 * the source project or the target account (a stored credential, a cloud this deployment does not
 * offer), shown above the buttons. The action names which (`field`); both travel as a `validation`
 * error and reach the form, not a toast. A failure thrown out of the `"use server"` export is a digest in a production
 * build; it becomes `unexpected`, toasted once with that digest as its reference.
 */
async function duplicateAction({
	sourceProjectId,
	values,
}: DuplicateVariables): Promise<ActionResult<DuplicateResult>> {
	try {
		// `tryDuplicateProjectForProvider`, not `duplicateProjectForProvider`: a THROWN refusal is
		// redacted to an opaque `digest` in a production build — the #4644 defect.
		const res = await tryDuplicateProjectForProvider(
			sourceProjectId,
			values.cloudIdentityId,
			values.region,
			values.projectName,
		);
		if (!res.ok) {
			// The action says where its refusal belongs. A key outside SERVER_FIELDS is shown above
			// the buttons (`FormRootError`), so a refusal about the target account never sits beside
			// the name field.
			const key = res.field === "project_name" ? "projectName" : "form";
			return {
				ok: false,
				error: { kind: "validation", message: res.error, fields: { [key]: [res.error] } },
			};
		}
		return { ok: true, data: { newProjectSlug: res.newProjectSlug, warnings: res.warnings } };
	} catch (err) {
		return { ok: false, error: { kind: "unexpected", ref: errorDigest(err) ?? "unavailable" } };
	}
}

/**
 * Dialog for duplicating a project onto a different cloud provider. `sourceProjectId` /
 * `sourceProjectName` identify the project being copied; `orgSlug` is used to navigate to the new
 * project's Architecture page on success.
 */
export function DuplicateProjectDialog(props: DuplicateProjectDialogProps) {
	// Mounted only while open: the dialog's read (and its query client) belongs to the open dialog,
	// so a project card or table row that merely CAN open it reads nothing and needs no provider —
	// and every open starts from a fresh form.
	return props.open ? <OpenDuplicateProjectDialog {...props} /> : null;
}

/** {@link DuplicateProjectDialog}'s props. */
interface DuplicateProjectDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	sourceProjectId: string;
	sourceProjectName: string;
	orgSlug: string;
}

/** The dialog itself, while it is open. */
function OpenDuplicateProjectDialog({
	open,
	onOpenChange,
	sourceProjectId,
	sourceProjectName,
	orgSlug,
}: DuplicateProjectDialogProps) {
	const router = useRouter();
	const t = useTranslations("projects.duplicate");

	// The source's design summary, the per-cloud default names and the target accounts — ONE GET
	// read (`projects.duplicateTargets`), made when the dialog opens. It used to be two server
	// actions in an effect, queued as POSTs behind every other action on the page, with a failure
	// reported only as a toast over a dialog that then said "No other-cloud accounts connected".
	const targets = useQuery({
		...orpc.projects.duplicateTargets.queryOptions({ input: { projectId: sourceProjectId } }),
		enabled: open,
		// An expected refusal (the project is gone, or not this viewer's to read) answers the same
		// the second time: no retry for it, and its own sentence below — not "try again".
		retry: retryUnlessRefused,
	});
	const targetsRefusal = targets.isError ? readRefusalOf(targets.error) : null;
	const sourceProvider = targets.data?.provider ?? null;
	const categories: DuplicateCategory[] = targets.data?.categories ?? [];
	const identities = targets.data?.identities ?? [];
	// The server's default name PER TARGET CLOUD, because the suffix names that cloud. Empty until
	// the read lands; the name field is pre-filled from it when an account is chosen.
	const suggestedNames: Partial<Record<CloudProviderSlug, string>> =
		targets.data?.suggestedNames ?? {};
	const loadingContext = open && targets.isPending;
	const [result, setResult] = useState<DuplicateResult | null>(null);

	const form = useForm<DuplicateFormValues>({
		resolver: zodResolver(duplicateFormSchema(t)),
		defaultValues: BLANK_DUPLICATE,
		mode: "onChange",
	});
	// Read during render so react-hook-form's proxy actually subscribes this component to them —
	// `form.formState.x` inside a callback alone does not.
	const { dirtyFields } = form.formState;
	const [cloudIdentityId, region] = useWatch({ control: form.control, name: WATCHED });

	/** Resets every field to its initial state (on close + after a successful duplicate). */
	const reset = useCallback(() => {
		form.reset(BLANK_DUPLICATE);
		setResult(null);
	}, [form]);

	// Every open starts from a clean form. This component mounts per open, so `result` starts null;
	// the form (an external store) is reset in an effect.
	useEffect(() => {
		if (open) form.reset(BLANK_DUPLICATE);
	}, [open, form]);

	// A clone is a new project: every read of the org's projects moves with it — the shell's list
	// (switcher, breadcrumbs, palette; F036), the setup guide, the usage counts, and the reads that
	// answer against the org's project names — and the overview's grid, so the copy is there when
	// the dialog closes whether or not the change stream is up.
	const duplicate = useActionMutation(duplicateAction, {
		outcome: { on: "screen" },
		invalidates: [
			orpc.overview.projects.key(),
			orpc.workspace.projects.key(),
			orpc.workspace.setupGuide.key(),
			orpc.usage.resources.key(),
			orpc.projects.nameAvailability.key(),
			orpc.projects.duplicateTargets.key(),
		],
		form: { instance: form, fields: SERVER_FIELDS },
		// No success toast: the dialog itself turns into the "Project duplicated" result.
		onSuccess: (duplicated) => setResult(duplicated),
	});
	// The mutation's own pending flag covers the whole round trip.
	const isSubmitting = duplicate.isPending;

	const targetIdentity = identities.find((i) => i.id === cloudIdentityId);
	const targetProvider =
		targetIdentity && isCloudProviderSlug(targetIdentity.provider)
			? targetIdentity.provider
			: undefined;

	/**
	 * Applies the target account: clears the region, and re-fills the name with that cloud's default.
	 *
	 * The name is only re-filled while the user has NOT edited it. The suffix names the target
	 * cloud, so a field still reading " (aws)" after the target moved to GCP would be wrong rather
	 * than merely stale — but silently discarding a name somebody typed would be worse. `setValue`
	 * without `shouldDirty` leaves the field pristine, so this keeps working across a second change
	 * of mind. `shouldValidate` is what makes an over-cap default say so on sight instead of on
	 * submit: that is the #4162 case, and it needs to be visible next to a field that can fix it.
	 */
	function onTargetAccountChange(id: string) {
		form.setValue("cloudIdentityId", id, { shouldValidate: true });
		form.setValue("region", "");
		if (dirtyFields.projectName) return;
		const identity = identities.find((i) => i.id === id);
		const slug =
			identity && isCloudProviderSlug(identity.provider)
				? identity.provider
				: undefined;
		const suggested = slug ? suggestedNames[slug] : undefined;
		if (suggested !== undefined) {
			form.setValue("projectName", suggested, { shouldValidate: true });
		}
	}

	/** Submits the duplication request and shows the conversion result, or the server's refusal. */
	function onSubmit(values: DuplicateFormValues) {
		// `submit` ignores a second call made before the first has settled; a failure is routed by
		// the mutation itself (the field, the form's root error, or one toast).
		duplicate.submit({ sourceProjectId, values });
	}

	/** Opens the new project's Architecture page so the user can review before the first deploy. */
	function openArchitecture() {
		if (!result) return;
		onOpenChange(false);
		router.push(projectHref(orgSlug, result.newProjectSlug));
	}

	// --- Success state: conversion notes + "open in canvas" ---
	if (result) {
		const grouped = groupWarnings(result.warnings);
		return (
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>{t("doneTitle")}</DialogTitle>
						<DialogDescription>
							{t.rich("doneDescription", {
								name: sourceProjectName,
								cloud: targetProvider ? getProvider(targetProvider).shortName : t("targetCloud"),
								strong: (chunks) => <span className="font-medium text-foreground">{chunks}</span>,
							})}
						</DialogDescription>
					</DialogHeader>

					{result.warnings.length > 0 ? (
						<ScrollArea className="max-h-64 rounded-md border border-border">
							<ul className="divide-y divide-border">
								{grouped.map((w, idx) => {
									const meta = SEVERITY_META[w.severity];
									const Icon = meta.icon;
									return (
										<li
											key={`${w.component}-${idx}`}
											className="flex items-start gap-2.5 p-3"
										>
											<Icon className={cn("mt-0.5 h-4 w-4 shrink-0", meta.tone)} />
											<div className="min-w-0 space-y-0.5">
												<div className="flex items-center gap-2">
													<span className="vx-label text-muted-foreground">
														{t(`severity.${w.severity}`)}
													</span>
													<span className="text-xs font-medium">
														{w.component}
													</span>
												</div>
												<p className="text-xs text-muted-foreground">
													{w.message}
												</p>
											</div>
										</li>
									);
								})}
							</ul>
						</ScrollArea>
					) : (
						<p className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
							{t("noNotes")}
						</p>
					)}

					<DialogFooter>
						<Button variant="outline" onClick={() => onOpenChange(false)}>
							{t("close")}
						</Button>
						<Button onClick={openArchitecture}>{t("openArchitecture")}</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		);
	}

	// --- Form state ---
	const targetRegionCodes = targetProvider
		? Object.keys(REGION_LABELS[targetProvider] ?? {})
		: [];
	const noTargets = !loadingContext && !targets.isError && identities.length === 0;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>
						{t.rich(sourceProvider ? "descriptionFrom" : "description", {
							name: sourceProjectName,
							cloud: sourceProvider ? getProvider(sourceProvider).shortName : "",
							strong: (chunks) => <span className="font-medium text-foreground">{chunks}</span>,
						})}
					</DialogDescription>
				</DialogHeader>

				<Form {...form}>
					<form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
						<FormField
							control={form.control}
							name="cloudIdentityId"
							render={({ field }) => (
								<FormItem>
									<FormLabel className="text-xs font-medium">
										{t("targetAccount")}
									</FormLabel>
									{targetsRefusal ? (
										<RegionRefusal compact refusal={targetsRefusal} subject={t("thisProject")} />
									) : targets.isError ? (
										<p role="alert" className="text-sm text-muted-foreground">
											{t("loadFailed")}{" "}
											<button
												type="button"
												onClick={() => void targets.refetch()}
												className="underline underline-offset-2 hover:text-foreground"
											>
												{t("tryAgain")}
											</button>
										</p>
									) : loadingContext ? (
										// The select's own height, so the dialog does not move when the accounts arrive.
										<SkeletonRoot>
											<Skeleton className="h-9 w-full" />
										</SkeletonRoot>
									) : noTargets ? (
										<p className="text-sm text-muted-foreground">
											{t.rich("noTargets", {
												link: (chunks) => (
													<Link
														href={`${globalHref(orgSlug, "connectors")}?type=cloud`}
														className="underline underline-offset-2 hover:text-foreground"
													>
														{chunks}
													</Link>
												),
											})}
										</p>
									) : (
										<Select
											value={field.value}
											onValueChange={onTargetAccountChange}
										>
											<FormControl>
												<SelectTrigger className="h-9 text-sm">
													<SelectValue placeholder={t("selectAccount")} />
												</SelectTrigger>
											</FormControl>
											<SelectContent>
												{identities.map((identity) => (
													<SelectItem key={identity.id} value={identity.id}>
														<span className="flex items-center gap-2">
															<ProviderIcon
																provider={identity.provider}
																size={16}
																className="shrink-0"
															/>
															<span>{identity.name}</span>
															{identity.displayId && (
																<span className="font-mono text-xs text-muted-foreground">
																	{identity.displayId}
																</span>
															)}
														</span>
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									)}
								</FormItem>
							)}
						/>

						<FormField
							control={form.control}
							name="region"
							render={({ field }) => (
								<FormItem>
									<FormLabel className="text-xs font-medium">
										{t("targetRegion")}
									</FormLabel>
									<Select
										value={field.value}
										onValueChange={field.onChange}
										disabled={!targetProvider}
									>
										<FormControl>
											<SelectTrigger className="h-9 text-sm">
												<SelectValue
													placeholder={
														targetProvider
															? t("selectRegion")
															: t("accountFirst")
													}
												/>
											</SelectTrigger>
										</FormControl>
										<SelectContent>
											{targetProvider &&
												groupRegions(targetRegionCodes, targetProvider).map(
													(group) => (
														<SelectGroup key={group.group}>
															<SelectLabel>{group.group}</SelectLabel>
															{group.regions.map((r) => (
																<SelectItem key={r.value} value={r.value}>
																	{r.label}{" "}
																	<span className="font-mono text-xs text-muted-foreground">
																		({r.value})
																	</span>
																</SelectItem>
															))}
														</SelectGroup>
													),
												)}
										</SelectContent>
									</Select>
								</FormItem>
							)}
						/>

						{/* The clone's name. Pre-filled with the server's derived default — edit it when
						    that default is too long, or when the copy deserves a name of its own. */}
						<FormField
							control={form.control}
							name="projectName"
							render={({ field }) => (
								<FormItem>
									<FormLabel className="text-xs font-medium">
										{t("newName")}
									</FormLabel>
									<FormControl>
										<Input
											className="h-9 text-sm"
											placeholder={
												targetProvider
													? t("namePlaceholder")
													: t("accountFirst")
											}
											{...field}
										/>
									</FormControl>
									<FormMessage className="text-ui-xs" />
								</FormItem>
							)}
						/>

						{/* Service-mapping preview — what each managed service becomes on the target. */}
						{sourceProvider && targetProvider && categories.length > 0 && (
							<div className="space-y-2">
								<Separator />
								<p className="vx-label text-muted-foreground">
									{t("serviceMapping")}
								</p>
								<ul className="space-y-1">
									{categories.map((cat) => {
										const field = CATEGORY_SERVICE[cat];
										const from = PROVIDERS[sourceProvider][field];
										const to = PROVIDERS[targetProvider][field];
										return (
											<li
												key={cat}
												className="flex items-center gap-2 text-xs"
											>
												<span className="w-16 shrink-0 text-muted-foreground">
													{t(`category.${cat}`)}
												</span>
												<span className="font-mono">{from}</span>
												<ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" />
												<span className="font-mono">{to}</span>
											</li>
										);
									})}
								</ul>
							</div>
						)}

						<FormRootError form={form} />

						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => onOpenChange(false)}
							>
								{t("cancel")}
							</Button>
							<Button
								type="submit"
								disabled={!cloudIdentityId || !region}
								pending={isSubmitting}
							>
								{isSubmitting ? t("duplicating") : t("duplicate")}
							</Button>
						</DialogFooter>
					</form>
				</Form>
			</DialogContent>
		</Dialog>
	);
}

/** Orders conversion warnings error → warning → info so the most severe surface first. */
function groupWarnings(warnings: ConversionWarning[]): ConversionWarning[] {
	const order = { error: 0, warning: 1, info: 2 } as const;
	return [...warnings].sort((a, b) => order[a.severity] - order[b.severity]);
}
