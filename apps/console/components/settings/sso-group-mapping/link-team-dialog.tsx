"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// LINK A TEAM TO A GROUP (#8651, artboards link-preview, link-empty-group, link-stale, link-already):
// preview, then confirm, in one dialog (Q11).
//
//   - Picking a team and a group reads the server's preview (`rpc.ssoGroupMapping.linkTeamPreview`):
//     who would be put on the team, then who would be taken off. The confirm stays disabled until the
//     preview lands.
//   - Removals need a tick, and the button carries the number ("Link and take 2 off"). The confirm
//     sends exactly the previewed removals; the server refuses with PREVIEW_STALE when they are no
//     longer who would be taken off. The dialog then re-reads the preview IN PLACE, marks who is new,
//     clears the tick and shows the server's sentence — it never retries on its own.
//   - A group nobody is in yet (`groupMembers` 0) is a warning, never a refusal (Q8).
//   - A team already linked is disabled in the picker; the race that links it meanwhile answers the
//     server's sentence and which group it follows.

import { zodResolver } from "@hookform/resolvers/zod";
import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { keepPreviousData, skipToken, useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import { z } from "zod";
import { linkTeamToGroup } from "@/app/server/actions/sso-group-mapping";
import { SettingsSelect, settingsControl, settingsControlSize } from "@/components/settings/settings-ui";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { GroupMappingRow } from "@/lib/rpc/procedures/sso-group-mapping";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import {
	emptyGroupWarning,
	linkConfirmLabel,
	linkLead,
	linkSummary,
	linkTick,
	ownersStay,
	reconcileSummary,
	removalAdvice,
} from "./group-mapping-copy";
import { type GroupOption, GroupPicker, sourceOfOption } from "./group-picker";
import { LinkPreviewLists } from "./link-preview-lists";

/** The form: a team, a group, and the tick removals need. */
const linkForm = (pickTeam: string, pickGroup: string) =>
	z.object({
		teamId: z.string().min(1, pickTeam),
		group: z.string().min(1, pickGroup),
		understood: z.boolean(),
	});

/** The form's values. */
type LinkInput = z.input<ReturnType<typeof linkForm>>;

/** The most teams the picker lists for one search. */
const TEAMS_SHOWN = 50;

/** The code the server's refusal of a stale confirm carries. */
const PREVIEW_STALE = "PREVIEW_STALE";

/** A linked team's name from its mapping, or a generic phrase. */
function linkedTeamName(mapping: GroupMappingRow | undefined, fallback: string): string {
	return mapping?.target.kind === "team" ? mapping.target.teamName : fallback;
}

/** The props of {@link LinkTeamDialog}. */
export interface LinkTeamDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	groups: readonly GroupOption[];
	groupsHelp: string;
	/** The org's mappings, to say which group an already-linked team follows. */
	mappings: readonly GroupMappingRow[];
}

/** The Link a team dialog. Mounted per opening, so each starts blank. */
export function LinkTeamDialog({ open, onOpenChange, groups, groupsHelp, mappings }: LinkTeamDialogProps) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
				{open ? (
					<LinkTeamForm groups={groups} groupsHelp={groupsHelp} mappings={mappings} onDone={() => onOpenChange(false)} />
				) : null}
			</DialogContent>
		</Dialog>
	);
}

/** The dialog's body: pickers, the preview, and the confirm. */
function LinkTeamForm({
	groups,
	groupsHelp,
	mappings,
	onDone,
}: Omit<LinkTeamDialogProps, "open" | "onOpenChange"> & { onDone: () => void }) {
	const [search, setSearch] = useState("");
	const [stale, setStale] = useState<{ message: string; previous: ReadonlySet<string> } | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	const t = useTranslations("access.groupMapping.link");
	const locale = useLocale();
	const schema = useMemo(() => linkForm(t("pickTeam"), t("pickGroup")), [t]);
	const form = useForm<LinkInput>({
		resolver: zodResolver(schema),
		defaultValues: { teamId: "", group: "", understood: false },
	});
	const teamId = useWatch({ control: form.control, name: "teamId" });
	const group = useWatch({ control: form.control, name: "group" });
	const understood = useWatch({ control: form.control, name: "understood" });
	const source = sourceOfOption(groups, group);

	const teams = useQuery({
		...orpc.members.teams.queryOptions({
			input: { search: search.trim() || undefined, limit: TEAMS_SHOWN },
			retry: retryUnlessRefused,
		}),
		placeholderData: keepPreviousData,
	});
	const linkedTeams = new Map(
		mappings.flatMap((m) => (m.target.kind === "team" ? [[m.target.teamId, m] as const] : [])),
	);
	const preview = useQuery({
		...orpc.ssoGroupMapping.linkTeamPreview.queryOptions({
			input: teamId !== "" && source !== null ? { teamId, source } : skipToken,
			retry: retryUnlessRefused,
		}),
		staleTime: 0,
	});

	const teamName = teams.data?.rows.find((row) => row.id === teamId)?.name ?? linkedTeamName(linkedTeams.get(teamId), t("theTeam"));
	const groupOption = groups.find((g) => g.value === group);
	const data = preview.data;
	const removals = data?.wouldRemove ?? [];

	const link = useActionMutation(linkTeamToGroup, {
		outcome: { on: "screen" },
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		onRefusal: (error) => {
			if (error.code === PREVIEW_STALE) {
				setStale({ message: error.message, previous: new Set(removals.map((p) => p.userId)) });
				form.setValue("understood", false);
				void preview.refetch();
				return;
			}
			setRefusal(error.message);
		},
		closes: () => onDone(),
		onSuccess: (result) => {
			// What it changed lands on the team's members, not here (row 3).
			notify.done(
				t("linked", {
					team: teamName,
					group: groupOption?.name ?? t("theGroup"),
					count: String(result.removed),
					summary: reconcileSummary(result.reconciled, locale),
				}),
				{ subject: `team-link:${teamName}` },
			);
		},
	});

	const alreadyLinked = data?.alreadyLinked === true ? linkedTeams.get(teamId) : undefined;
	const needsTick = removals.length > 0;
	const ready = data !== undefined && !data.alreadyLinked && !preview.isFetching;
	const canConfirm = ready && (!needsTick || understood) && source !== null;

	const submit = form.handleSubmit((values) => {
		if (!source || !data) return;
		setRefusal(null);
		setStale(null);
		link.submit({ teamId: values.teamId, source, confirmRemovals: removals.map((p) => p.userId) });
	});

	return (
		<form noValidate onSubmit={(e) => void submit(e)} className="grid gap-4">
			<DialogHeader>
				<DialogTitle>{t("title")}</DialogTitle>
				<DialogDescription>{linkLead(locale)}</DialogDescription>
			</DialogHeader>

			{stale ? (
				<Alert variant="destructive">
					<AlertDescription>
						{t("stale", { message: stale.message })}
					</AlertDescription>
				</Alert>
			) : null}
			{refusal ? (
				<Alert variant="destructive">
					<AlertDescription>{refusal}</AlertDescription>
				</Alert>
			) : null}

			<div className="grid gap-3 sm:grid-cols-2">
				<div className="grid gap-1.5">
					<span className="text-ui-xs text-text-tertiary">{t("team")}</span>
					<input
						type="search"
						aria-label={t("findTeam")}
						placeholder={t("findTeam")}
						className={cn(settingsControl, settingsControlSize)}
						value={search}
						onChange={(e) => setSearch(e.target.value)}
					/>
					<Controller
						control={form.control}
						name="teamId"
						render={({ field, fieldState }) => (
							<>
								<SettingsSelect
									aria-label={t("team")}
									value={field.value}
									onChange={(next) => {
										setStale(null);
										setRefusal(null);
										form.setValue("understood", false);
										field.onChange(next);
									}}
									placeholder={t("pickTeam")}
									options={(teams.data?.rows ?? []).map((row) => ({
										value: row.id,
										label: row.managedBy ? t("teamLinked", { name: row.name }) : row.name,
									}))}
								/>
								{fieldState.error?.message ? (
									<p role="alert" className="text-ui-xs text-destructive">
										{fieldState.error.message}
									</p>
								) : null}
							</>
						)}
					/>
				</div>
				<Controller
					control={form.control}
					name="group"
					render={({ field, fieldState }) => (
						<GroupPicker
							label={t("group")}
							groups={groups}
							value={field.value}
							onChange={(next) => {
								setStale(null);
								setRefusal(null);
								form.setValue("understood", false);
								field.onChange(next);
							}}
							help={groupsHelp}
							error={fieldState.error?.message}
						/>
					)}
				/>
			</div>

			{teamId !== "" && source !== null ? (
				<section aria-label={t("whatChanges")} aria-live="polite" className="space-y-3">
					{preview.isError && !data ? (
						<Alert variant="destructive">
							<AlertDescription>
								{preview.error instanceof Error ? preview.error.message : t("previewFailed")}
							</AlertDescription>
						</Alert>
					) : !data || (preview.isFetching && !stale) ? (
						<div className="space-y-2" data-state="loading">
							<p className="text-ui-sm text-text-secondary">{t("working")}</p>
							<Skeleton className="h-16 w-full" />
							<Skeleton className="h-16 w-full" />
						</div>
					) : data.alreadyLinked ? (
						<Alert>
							<AlertDescription>
								{t("alreadyLinked")}
								{alreadyLinked
									? t("follows", {
											group:
												alreadyLinked.source.kind === "claim"
													? alreadyLinked.source.label
													: (alreadyLinked.source.displayName ?? t("aScimGroup")),
										})
									: null}{" "}
								{t("oneGroup")}
							</AlertDescription>
						</Alert>
					) : (
						<>
							<p className="text-ui-sm text-text-primary">
								{linkSummary(teamName, data.wouldAdd.length, data.wouldRemove.length, locale)}
							</p>
							{data.groupMembers === 0 && groupOption ? (
								<Alert>
									<AlertDescription>{emptyGroupWarning(groupOption.name, groupOption.kind, teamName, locale)}</AlertDescription>
								</Alert>
							) : null}
							<LinkPreviewLists
								wouldAdd={data.wouldAdd}
								wouldRemove={data.wouldRemove}
								previousRemovals={stale?.previous}
								removalNote={groupOption ? removalAdvice(groupOption.name, locale) : undefined}
							/>
							{needsTick ? (
								<Controller
									control={form.control}
									name="understood"
									render={({ field }) => (
										<label className="flex items-start gap-2 text-ui-sm text-text-primary">
											<Checkbox
												checked={field.value}
												onCheckedChange={(checked) => field.onChange(checked === true)}
												className="mt-0.5"
											/>
											<span>
												{linkTick(teamName, removals, locale)} {ownersStay(locale)}
											</span>
										</label>
									)}
								/>
							) : (
								<p className="text-ui-sm text-text-secondary">
									{t("nobodyOff", { team: teamName })} {ownersStay(locale)}
								</p>
							)}
						</>
					)}
				</section>
			) : null}

			<DialogFooter>
				{data && !data.alreadyLinked ? (
					<Button type="button" variant="ghost" size="sm" disabled={link.isPending} onClick={() => void preview.refetch()}>
						{t("previewAgain")}
					</Button>
				) : null}
				<Button type="button" variant="ghost" size="sm" disabled={link.isPending} onClick={onDone}>
					{t("cancel")}
				</Button>
				<Button
					type="submit"
					size="sm"
					variant={needsTick ? "destructive" : "default"}
					disabled={!canConfirm}
					pending={link.isPending}
				>
					{link.isPending ? t("linking") : linkConfirmLabel(removals.length, locale)}
				</Button>
			</DialogFooter>
		</form>
	);
}
