// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words the Group mapping section, its dialogs, the Teams and Members marks and the approval
// sheet are built from (EDN-E6-UI, #8651; management design/group-mapping-2026-12-05). Pure: no
// React, no server imports, so each sentence is unit-testable and the section, its confirmations and
// the approval sheet cannot word one thing two ways. The CLI prints the same words
// (apps/cli/cmd/group_mapping*.go).

import type { IdpGroupSource, IdpMappedMemberRole } from "@/lib/db/schema/enterprise-identity";
import type {
	GroupMappingRow,
	GroupSourceSwitchPreview,
	SourceSwitchRole,
	SourceSwitchTeam,
} from "@/lib/rpc/procedures/sso-group-mapping";
import { createTranslator } from "next-intl";
import { joinPhrase } from "@/components/settings/sso-policy/sso-policy-copy";
import type { Locale } from "@/i18n/locales";
import bgGroupMappingCopy from "@/i18n/messages/bg/group-mapping-copy.json";
import enGroupMappingCopy from "@/i18n/messages/en/group-mapping-copy.json";

/**
 * This helper's words, per language: only its own namespace file, not the catalogue index or the whole
 * `access` namespace. Organization pages (members, teams, activity, approvals) import these helpers,
 * so whatever they import rides in those routes' first-load JS (R10, `apps/console/perf-budgets.yaml`).
 */
const GROUP_MAPPING_COPY: Readonly<Record<Locale, { groupMappingCopy: typeof enGroupMappingCopy }>> = {
	en: { groupMappingCopy: enGroupMappingCopy },
	bg: { groupMappingCopy: bgGroupMappingCopy },
};

/** This module's sentences in `locale` — pure, so a unit test and a client component word them alike. */
function copyIn(locale: Locale) {
	return createTranslator({ locale, messages: GROUP_MAPPING_COPY[locale], namespace: "groupMappingCopy" });
}

/** The element id of the Group mapping section ("Single sign-on › Group mapping" links scroll to it). */
export const GROUP_MAPPING_ANCHOR = "sso-group-mapping";

/** How many people a preview list names before it collapses into "and N more". */
export const PREVIEW_LIST_SHOWN = 8;

/** The section's lead sentence. */
export function sectionLead(locale: Locale = "en"): string {
	return copyIn(locale)("sectionLead");
}

/** The sentence said wherever a change is described (design decision 6). */
export function ownersStay(locale: Locale = "en"): string {
	return copyIn(locale)("ownersStay");
}

/** Each group source: its name and what choosing it means. */
export function sourceOptions(locale: Locale = "en"): readonly { value: IdpGroupSource; label: string; help: string }[] {
	const t = copyIn(locale);
	return (["none", "scim", "sso_claim"] as const).map((value) => ({
		value,
		label: t(`source.${value}.label`),
		help: t(`source.${value}.help`),
	}));
}

/** A group source's name. */
export function sourceLabel(source: IdpGroupSource, locale: Locale = "en"): string {
	return sourceOptions(locale).find((o) => o.value === source)?.label ?? source;
}

/** The kind of group a source reads, or null for `none`. */
function kindOfSource(source: IdpGroupSource): "claim" | "scim" | null {
	if (source === "sso_claim") return "claim";
	if (source === "scim") return "scim";
	return null;
}

/** A mapped role's name, as the members page names it. */
export function roleLabel(role: IdpMappedMemberRole, locale: Locale = "en"): string {
	return copyIn(locale)(role === "admin" ? "roleAdmin" : "roleMember");
}

/** "1 person", "3 people". */
export function peoplePhrase(count: number, locale: Locale = "en"): string {
	return copyIn(locale)("people", { count });
}

/** "1 team", "2 teams". */
function teamsPhrase(count: number, locale: Locale): string {
	return copyIn(locale)("teams", { count });
}

/** "1 mapping", "3 mappings". */
function mappingsPhrase(count: number, locale: Locale): string {
	return copyIn(locale)("mappings", { count });
}

/** A mapping's group, by name, and its kind: "Platform engineers · claim". */
export function groupLabelOf(source: GroupMappingRow["source"], locale: Locale = "en"): string {
	const t = copyIn(locale);
	const name = source.kind === "claim" ? source.label : (source.displayName ?? t("deletedScimGroup"));
	return t(source.kind === "claim" ? "groupLabelClaim" : "groupLabelScim", { name });
}

/** The plain name of a mapping's group, for sentences. */
export function groupNameOf(source: GroupMappingRow["source"], locale: Locale = "en"): string {
	return source.kind === "claim" ? source.label : (source.displayName ?? copyIn(locale)("deletedScimGroupLower"));
}

/** What a mapping gives: "Team Platform", "Role Admin". */
export function targetLabelOf(target: GroupMappingRow["target"], locale: Locale = "en"): string {
	const t = copyIn(locale);
	return target.kind === "team"
		? t("targetTeam", { name: target.teamName })
		: t("targetRole", { role: roleLabel(target.role, locale) });
}

/** Whether a mapping applies under the org's group source: its group is of the source's kind. */
export function mappingApplies(mapping: Pick<GroupMappingRow, "source">, source: IdpGroupSource): boolean {
	return kindOfSource(source) === mapping.source.kind;
}

/** Why a mapping does not apply, for its Status cell. */
export function notAppliedReason(source: IdpGroupSource, locale: Locale = "en"): string {
	const t = copyIn(locale);
	return source === "none" ? t("noSource") : t("sourceIs", { source: sourceLabel(source, locale) });
}

// ── The source switch (#8651 Q1) ─────────────────────────────────────────────────────────────────

/** Whether a source-switch preview changes anything a person would want to confirm. */
export function switchNeedsConfirm(preview: GroupSourceSwitchPreview): boolean {
	return (
		preview.stopping.teams.length + preview.stopping.roles.length + preview.starting.teams.length + preview.starting.roles.length >
			0 || preview.peopleTakenOff > 0
	);
}

/** The teams a switch empties: those left with nobody but owners after losing people. */
function emptiedTeams(preview: GroupSourceSwitchPreview): SourceSwitchTeam[] {
	return [...preview.stopping.teams, ...preview.starting.teams].filter((t) => t.emptied && t.wouldRemove > 0);
}

/** The switch confirmation's title. */
export function switchTitle(preview: GroupSourceSwitchPreview, locale: Locale = "en"): string {
	const t = copyIn(locale);
	return preview.to === "none" ? t("switchOffTitle") : t("switchTitle", { source: sourceLabel(preview.to, locale) });
}

/** The switch confirmation's description. */
export function switchDescription(preview: GroupSourceSwitchPreview, locale: Locale = "en"): string {
	const t = copyIn(locale);
	if (preview.to === "none") {
		const parts: string[] = [];
		if (preview.teamsLosingPeople > 0) {
			parts.push(t("offTeamsLose", { teams: teamsPhrase(preview.teamsLosingPeople, locale) }));
		}
		if (preview.rolesRestored > 0) parts.push(t("offRolesBack", { people: peoplePhrase(preview.rolesRestored, locale) }));
		const effect = parts.length > 0 ? ` ${capitalize(joinPhrase(parts, "and", locale))}.` : "";
		return t("offDescription", { effect });
	}
	const from = kindOfSource(preview.from);
	const to = kindOfSource(preview.to);
	const stops = from ? t(from === "claim" ? "stopsClaim" : "stopsScim") : null;
	const starts = to ? t(to === "claim" ? "startsClaim" : "startsScim") : null;
	const what = joinPhrase(
		[stops, starts].filter((p): p is string => p !== null),
		"and",
		locale,
	);
	return t("switchDescription", { what });
}

/** The switch confirmation's primary button: it names the effect, never "Confirm". */
export function switchConfirmLabel(preview: GroupSourceSwitchPreview, locale: Locale = "en"): string {
	const t = copyIn(locale);
	const off = preview.to === "none";
	if (preview.teamsLosingPeople === 0) return t(off ? "turnOffLabel" : "switchSource");
	const emptied = emptiedTeams(preview).length;
	if (emptied === preview.teamsLosingPeople) {
		return t(off ? "offAndEmpty" : "switchAndEmpty", { teams: teamsPhrase(emptied, locale) });
	}
	return t(off ? "offAndTake" : "switchAndTake", {
		people: peoplePhrase(preview.peopleTakenOff, locale),
		teams: teamsPhrase(preview.teamsLosingPeople, locale),
	});
}

/** The tick a switch that takes people off a team needs. */
export function switchTick(preview: GroupSourceSwitchPreview, locale: Locale = "en"): string {
	return copyIn(locale)("switchTick", {
		people: peoplePhrase(preview.peopleTakenOff, locale),
		teams: teamsPhrase(preview.teamsLosingPeople, locale),
	});
}

/** One team line of the switch warning: "Emptied: 9 people taken off", "3 put on, 1 taken off". */
export function switchTeamEffect(team: SourceSwitchTeam, locale: Locale = "en"): string {
	const t = copyIn(locale);
	if (team.wouldRemove > 0 && team.emptied) return t("teamEmptied", { people: peoplePhrase(team.wouldRemove, locale) });
	const parts: string[] = [];
	if (team.wouldAdd > 0) parts.push(t("putOn", { count: String(team.wouldAdd) }));
	if (team.wouldRemove > 0) parts.push(t("takenOff", { count: String(team.wouldRemove) }));
	return parts.length > 0 ? capitalize(parts.join(", ")) : t("nobodyMoves");
}

/** One role line of the switch warning, for a mapping that stops or starts. */
export function switchRoleEffect(role: SourceSwitchRole, stopping: boolean, locale: Locale = "en"): string {
	const t = copyIn(locale);
	if (stopping) {
		return role.people > 0 ? t("rolesBack", { people: peoplePhrase(role.people, locale) }) : t("nobodysRoleChanges");
	}
	return role.people > 0
		? t("peopleBecome", { people: peoplePhrase(role.people, locale), role: roleLabel(role.role, locale) })
		: t("appliesToNobody");
}

/** The heading over the mappings that stop applying. */
export function stoppingHeading(preview: GroupSourceSwitchPreview, locale: Locale = "en"): string {
	const n = preview.stopping.teams.length + preview.stopping.roles.length;
	const from = kindOfSource(preview.from);
	return copyIn(locale)(from === "scim" ? "stoppingScim" : "stoppingClaim", { mappings: mappingsPhrase(n, locale) });
}

/** The heading over the mappings that start applying. */
export function startingHeading(preview: GroupSourceSwitchPreview, locale: Locale = "en"): string {
	const n = preview.starting.teams.length + preview.starting.roles.length;
	const to = kindOfSource(preview.to);
	return copyIn(locale)(to === "scim" ? "startingScim" : "startingClaim", { mappings: mappingsPhrase(n, locale) });
}

/** What is kept, said under the switch warning. */
export function switchKept(locale: Locale = "en"): string {
	return copyIn(locale)("switchKept");
}

// ── Linking a team (#8651 Q8, Q11) ───────────────────────────────────────────────────────────────

/** The link-team dialog's lead. */
export function linkLead(locale: Locale = "en"): string {
	return copyIn(locale)("linkLead");
}

/** The summary line of a link preview. */
export function linkSummary(teamName: string, adds: number, removes: number, locale: Locale = "en"): string {
	const t = copyIn(locale);
	if (adds === 0 && removes === 0) return t("linkNobody", { team: teamName });
	const parts: string[] = [];
	if (adds > 0) parts.push(t("linkPutOn", { people: peoplePhrase(adds, locale), team: teamName }));
	if (removes > 0) parts.push(t("takenOff", { count: String(removes) }));
	return t("linkSummary", { parts: parts.join(", ") });
}

/** The tick a link that takes people off the team needs, naming them when there are few. */
export function linkTick(
	teamName: string,
	removals: readonly { name: string | null; email: string }[],
	locale: Locale = "en",
): string {
	const t = copyIn(locale);
	if (removals.length <= 3) {
		return t("linkTickNamed", {
			names: joinPhrase(
				removals.map((p) => p.name ?? p.email),
				"and",
				locale,
			),
			team: teamName,
		});
	}
	return t("linkTickAll", { count: String(removals.length), team: teamName });
}

/** The link confirm's primary button. */
export function linkConfirmLabel(removes: number, locale: Locale = "en"): string {
	const t = copyIn(locale);
	return removes > 0 ? t("linkAndTake", { count: String(removes) }) : t("linkTeam");
}

/** The warning when the group has nobody in it yet (Q8: warn, never refuse). */
export function emptyGroupWarning(group: string, kind: "claim" | "scim", teamName: string, locale: Locale = "en"): string {
	return copyIn(locale)(kind === "scim" ? "emptyScim" : "emptyClaim", { group, team: teamName });
}

/** The removal advice under the "Taken off the team" list. */
export function removalAdvice(group: string, locale: Locale = "en"): string {
	return copyIn(locale)("removalAdvice", { group });
}

// ── Removing ─────────────────────────────────────────────────────────────────────────────────────

/** The remove-link confirmation's title. */
export function linkRemovalTitle(teamName: string, group: string, locale: Locale = "en"): string {
	return copyIn(locale)("linkRemovalTitle", { team: teamName, group });
}

/** The remove-link confirmation's description. */
export function linkRemovalDescription(teamName: string, people: number, locale: Locale = "en"): string {
	return copyIn(locale)("linkRemovalDescription", { team: teamName, people: peoplePhrase(people, locale) });
}

/** The remove-link confirmation's primary button. */
export function linkRemovalLabel(people: number, locale: Locale = "en"): string {
	const t = copyIn(locale);
	return people > 0 ? t("linkRemovalTake", { count: String(people) }) : t("linkRemoval");
}

/** The remove-role-mapping confirmation's title. */
export function roleMappingRemovalTitle(group: string, role: IdpMappedMemberRole, locale: Locale = "en"): string {
	return copyIn(locale)("roleRemovalTitle", { group, role: roleLabel(role, locale) });
}

/** The remove-role-mapping confirmation's description. */
export function roleMappingRemovalDescription(role: IdpMappedMemberRole, people: number, locale: Locale = "en"): string {
	return copyIn(locale)("roleRemovalDescription", { people: peoplePhrase(people, locale), role: roleLabel(role, locale) });
}

/** The delete-claim-group confirmation's title. */
export function claimGroupDeletionTitle(label: string, locale: Locale = "en"): string {
	return copyIn(locale)("claimDeleteTitle", { label });
}

/** The delete-claim-group confirmation's description. */
export function claimGroupDeletionDescription(mappings: number, locale: Locale = "en"): string {
	const t = copyIn(locale);
	if (mappings === 0) return t("claimDeleteNone");
	return t("claimDeleteSome", { mappings: mappingsPhrase(mappings, locale), count: mappings });
}

/** The delete-claim-group confirmation's primary button. */
export function claimGroupDeletionLabel(mappings: number, locale: Locale = "en"): string {
	const t = copyIn(locale);
	return mappings > 0 ? t("claimDeleteWith", { mappings: mappingsPhrase(mappings, locale) }) : t("claimDelete");
}

// ── Results ──────────────────────────────────────────────────────────────────────────────────────

/** What re-applying the mappings changed, as the toast says it. */
export function reconcileSummary(
	r: { members: number; teamsAdded: number; teamsRemoved: number; rolesSet: number },
	locale: Locale = "en",
): string {
	const t = copyIn(locale);
	const parts: string[] = [];
	if (r.teamsAdded > 0) parts.push(t("reconcilePutOn", { count: String(r.teamsAdded) }));
	if (r.teamsRemoved > 0) parts.push(t("reconcileTakenOff", { count: String(r.teamsRemoved) }));
	if (r.rolesSet > 0) parts.push(t("reconcileRoles", { count: r.rolesSet }));
	const lead = t("reconcileLead", { count: r.members });
	return parts.length > 0 ? t("reconcileChanged", { lead, parts: parts.join(" · ") }) : t("reconcileNothing", { lead });
}

// ── The missing groups claim (#8651 Q6) ─────────────────────────────────────────────────────────

/** The notice over the claim groups when recent sign-ins carried no groups claim. */
export function claimMissingNotice(count: number, days: number, locale: Locale = "en"): string {
	return copyIn(locale)("claimMissing", { count, days: String(days) });
}

/** The Activity page, filtered to refused single sign-on events: the sign-ins without a groups claim. */
export function claimMissingActivityHref(orgSlug: string): string {
	// One `eventTokens` parameter, comma-joined: the list codec's array form (lib/query/filter-url-codec.ts).
	const query = new URLSearchParams({ eventTokens: "type:sso_provider,result:deny" });
	return `/${orgSlug}/~/settings/activity?${query.toString()}`;
}

// ── Where the IdP's hand shows (#8651 Q3, Q4, Q11) ──────────────────────────────────────────────

/** The mark a linked team carries on the Teams page and in a member's team chips. */
export const MANAGED_BY_IDP = "Managed by IdP";

/** {@link MANAGED_BY_IDP} in `locale`. */
export function managedByIdp(locale: Locale = "en"): string {
	return copyIn(locale)("managedByIdp");
}

/** The reason a linked team's roster controls are disabled. */
export function managedTeamReason(group: string | null, locale: Locale = "en"): string {
	const t = copyIn(locale);
	const where = group ? t("managedTeamWhereGroup", { group }) : t("managedTeamWhere");
	return t("managedTeamReason", { where });
}

/** A member's linked-team chip tooltip. */
export function managedTeamChipTitle(team: string, group: string | null, locale: Locale = "en"): string {
	const t = copyIn(locale);
	return group ? t("chipGroup", { team, group }) : t("chipNoGroup", { team });
}

/** The reason a mapped member's role select is disabled. */
export function managedRoleReason(groups: readonly string[], locale: Locale = "en"): string {
	const t = copyIn(locale);
	const through =
		groups.length === 0 ? t("throughMapping") : t("throughGroups", { groups: joinPhrase(groups, "and", locale) });
	return t("managedRoleReason", { through });
}

/** The line under a mapped member's role. */
export function managedRoleLine(groups: readonly string[], locale: Locale = "en"): string {
	const t = copyIn(locale);
	return groups.length === 0 ? t("fromIdpGroup") : t("fromIdpGroups", { groups: joinPhrase(groups, "and", locale) });
}

/** The owner's line on a linked team (#8651 Q11). */
export const OWNER_ON_LINKED_TEAM = "Owner: stays while linked, whatever the group says";

/** {@link OWNER_ON_LINKED_TEAM} in `locale`. */
export function ownerOnLinkedTeam(locale: Locale = "en"): string {
	return copyIn(locale)("ownerOnLinkedTeam");
}

/** "Platform engineers" → "Platform engineers" — capitalises the first letter of a sentence. */
function capitalize(text: string): string {
	return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1);
}
