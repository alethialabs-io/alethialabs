"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT SWITCHING THE GROUP SOURCE WOULD CHANGE (#8651 Q1): the source-switch preview as a list —
// the mappings that stop applying, then those that start, each team with who it loses and gains and
// each role mapping with whom it reaches. Exact, because it is the server's preview
// (`rpc.ssoGroupMapping.sourceSwitchPreview`), read as if the source were already switched. Shared by
// the Save confirmation and the approval sheet of an agent's `set_source` request (Q12).

import { SectionHeading } from "@repo/ui/section-heading";
import { useLocale, useTranslations } from "next-intl";
import type { GroupSourceSwitchPreview, SourceSwitchRole, SourceSwitchTeam } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	switchKept,
	startingHeading,
	stoppingHeading,
	switchRoleEffect,
	switchTeamEffect,
	targetLabelOf,
} from "./group-mapping-copy";

/** The switch warning's body for one preview. */
export function SourceSwitchWarning({ preview }: { preview: GroupSourceSwitchPreview }) {
	const stops = preview.stopping.teams.length + preview.stopping.roles.length;
	const starts = preview.starting.teams.length + preview.starting.roles.length;
	const locale = useLocale();
	return (
		<div className="space-y-3 text-ui-sm" data-slot="source-switch-warning">
			{stops > 0 ? (
				<Group title={stoppingHeading(preview, locale)} teams={preview.stopping.teams} roles={preview.stopping.roles} stopping />
			) : null}
			{starts > 0 ? (
				<Group
					title={startingHeading(preview, locale)}
					teams={preview.starting.teams}
					roles={preview.starting.roles}
					stopping={false}
				/>
			) : null}
			<p className="text-text-secondary">{switchKept(locale)}</p>
		</div>
	);
}

/** One block of the warning: its heading and one line per mapping. */
function Group({
	title,
	teams,
	roles,
	stopping,
}: {
	title: string;
	teams: readonly SourceSwitchTeam[];
	roles: readonly SourceSwitchRole[];
	stopping: boolean;
}) {
	const locale = useLocale();
	return (
		<section aria-label={title} className="space-y-1.5">
			<SectionHeading level={4} title={title} />
			<ul className="divide-y divide-border rounded-md border border-border">
				{teams.map((t) => (
					<Line
						key={t.mappingId}
						what={targetLabelOf({ kind: "team", teamId: t.teamId, teamName: t.teamName }, locale)}
						group={t.group}
						effect={switchTeamEffect(t, locale)}
					/>
				))}
				{roles.map((r) => (
					<Line
						key={r.mappingId}
						what={targetLabelOf({ kind: "role", role: r.role }, locale)}
						group={r.group}
						effect={switchRoleEffect(r, stopping, locale)}
					/>
				))}
			</ul>
		</section>
	);
}

/** One mapping's line: what it gives, from which group, and what the switch does to it. */
function Line({ what, group, effect }: { what: string; group: string | null; effect: string }) {
	const t = useTranslations("access.groupMapping.warning");
	return (
		<li className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
			<span className="min-w-0 text-text-primary">
				{what} <span className="text-text-secondary">← {group ?? t("deletedGroup")}</span>
			</span>
			<span className="shrink-0 text-text-secondary">{effect}</span>
		</li>
	);
}
