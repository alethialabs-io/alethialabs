"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT SWITCHING THE GROUP SOURCE WOULD CHANGE (#8651 Q1): the source-switch preview as a list —
// the mappings that stop applying, then those that start, each team with who it loses and gains and
// each role mapping with whom it reaches. Exact, because it is the server's preview
// (`rpc.ssoGroupMapping.sourceSwitchPreview`), read as if the source were already switched. Shared by
// the Save confirmation and the approval sheet of an agent's `set_source` request (Q12).

import { SectionHeading } from "@repo/ui/section-heading";
import type { GroupSourceSwitchPreview, SourceSwitchRole, SourceSwitchTeam } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	roleLabel,
	SWITCH_KEPT,
	startingHeading,
	stoppingHeading,
	switchRoleEffect,
	switchTeamEffect,
} from "./group-mapping-copy";

/** The switch warning's body for one preview. */
export function SourceSwitchWarning({ preview }: { preview: GroupSourceSwitchPreview }) {
	const stops = preview.stopping.teams.length + preview.stopping.roles.length;
	const starts = preview.starting.teams.length + preview.starting.roles.length;
	return (
		<div className="space-y-3 text-ui-sm" data-slot="source-switch-warning">
			{stops > 0 ? (
				<Group title={stoppingHeading(preview)} teams={preview.stopping.teams} roles={preview.stopping.roles} stopping />
			) : null}
			{starts > 0 ? (
				<Group
					title={startingHeading(preview)}
					teams={preview.starting.teams}
					roles={preview.starting.roles}
					stopping={false}
				/>
			) : null}
			<p className="text-text-secondary">{SWITCH_KEPT}</p>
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
	return (
		<section aria-label={title} className="space-y-1.5">
			<SectionHeading level={4} title={title} />
			<ul className="divide-y divide-border rounded-md border border-border">
				{teams.map((t) => (
					<Line key={t.mappingId} what={`Team ${t.teamName}`} group={t.group} effect={switchTeamEffect(t)} />
				))}
				{roles.map((r) => (
					<Line
						key={r.mappingId}
						what={`Role ${roleLabel(r.role)}`}
						group={r.group}
						effect={switchRoleEffect(r, stopping)}
					/>
				))}
			</ul>
		</section>
	);
}

/** One mapping's line: what it gives, from which group, and what the switch does to it. */
function Line({ what, group, effect }: { what: string; group: string | null; effect: string }) {
	return (
		<li className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
			<span className="min-w-0 text-text-primary">
				{what} <span className="text-text-secondary">← {group ?? "a deleted SCIM group"}</span>
			</span>
			<span className="shrink-0 text-text-secondary">{effect}</span>
		</li>
	);
}
