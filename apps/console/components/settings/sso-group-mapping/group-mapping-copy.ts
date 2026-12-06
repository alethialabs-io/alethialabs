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
import { joinPhrase } from "@/components/settings/sso-policy/sso-policy-copy";

/** The element id of the Group mapping section ("Single sign-on › Group mapping" links scroll to it). */
export const GROUP_MAPPING_ANCHOR = "sso-group-mapping";

/** How many people a preview list names before it collapses into "and N more". */
export const PREVIEW_LIST_SHOWN = 8;

/** The section's lead sentence. */
export const SECTION_LEAD = "Your identity provider's groups decide who is on a team and who is an admin. Owners are never changed.";

/** The sentence said wherever a change is described (design decision 6). */
export const OWNERS_STAY = "Owners stay.";

/** Each group source: its name and what choosing it means. */
export const SOURCE_OPTIONS: readonly { value: IdpGroupSource; label: string; help: string }[] = [
	{ value: "none", label: "None", help: "Groups are not read. Teams and roles are set by hand." },
	{
		value: "scim",
		label: "SCIM",
		help: "The groups your IdP pushes through SCIM provisioning. Changes apply when it pushes.",
	},
	{
		value: "sso_claim",
		label: "SSO sign-in claim",
		help: "The groups in each sign-in. Changes apply at the person's next sign-in, or at the daily sync.",
	},
];

/** A group source's name. */
export function sourceLabel(source: IdpGroupSource): string {
	return SOURCE_OPTIONS.find((o) => o.value === source)?.label ?? source;
}

/** The kind of group a source reads, or null for `none`. */
function kindOfSource(source: IdpGroupSource): "claim" | "scim" | null {
	if (source === "sso_claim") return "claim";
	if (source === "scim") return "scim";
	return null;
}

/** A mapped role's name, as the members page names it. */
export function roleLabel(role: IdpMappedMemberRole): string {
	return role === "admin" ? "Admin" : "Member";
}

/** "1 person", "3 people". */
export function peoplePhrase(count: number): string {
	return `${count} ${count === 1 ? "person" : "people"}`;
}

/** "1 team", "2 teams". */
function teamsPhrase(count: number): string {
	return `${count} ${count === 1 ? "team" : "teams"}`;
}

/** "1 mapping", "3 mappings". */
function mappingsPhrase(count: number): string {
	return `${count} ${count === 1 ? "mapping" : "mappings"}`;
}

/** A mapping's group, by name, and its kind: "Platform engineers · claim". */
export function groupLabelOf(source: GroupMappingRow["source"]): string {
	const name = source.kind === "claim" ? source.label : (source.displayName ?? "A deleted SCIM group");
	return `${name} · ${source.kind === "claim" ? "claim" : "SCIM"}`;
}

/** The plain name of a mapping's group, for sentences. */
export function groupNameOf(source: GroupMappingRow["source"]): string {
	return source.kind === "claim" ? source.label : (source.displayName ?? "a deleted SCIM group");
}

/** What a mapping gives: "Team Platform", "Role Admin". */
export function targetLabelOf(target: GroupMappingRow["target"]): string {
	return target.kind === "team" ? `Team ${target.teamName}` : `Role ${roleLabel(target.role)}`;
}

/** Whether a mapping applies under the org's group source: its group is of the source's kind. */
export function mappingApplies(mapping: Pick<GroupMappingRow, "source">, source: IdpGroupSource): boolean {
	return kindOfSource(source) === mapping.source.kind;
}

/** Why a mapping does not apply, for its Status cell. */
export function notAppliedReason(source: IdpGroupSource): string {
	return source === "none" ? "No group source is chosen" : `The source is the ${sourceLabel(source)}`;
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
export function switchTitle(preview: GroupSourceSwitchPreview): string {
	return preview.to === "none" ? "Turn group mapping off?" : `Switch the group source to ${sourceLabel(preview.to)}?`;
}

/** The switch confirmation's description. */
export function switchDescription(preview: GroupSourceSwitchPreview): string {
	if (preview.to === "none") {
		const parts: string[] = [];
		if (preview.teamsLosingPeople > 0) parts.push(`the ${teamsPhrase(preview.teamsLosingPeople)} linked to a group lose their members (owners stay)`);
		if (preview.rolesRestored > 0) parts.push(`${peoplePhrase(preview.rolesRestored)} go back to their earlier role`);
		const effect = parts.length > 0 ? ` ${capitalize(joinPhrase(parts, "and"))}.` : "";
		return `With the source set to None, no mapping applies.${effect} Teams become editable by hand.`;
	}
	const from = kindOfSource(preview.from);
	const to = kindOfSource(preview.to);
	const stops = from ? `the mappings on ${from === "claim" ? "SSO claim groups" : "SCIM groups"} stop applying` : null;
	const starts = to ? `the ${to === "claim" ? "SSO claim" : "SCIM"} ones start` : null;
	const what = [stops, starts].filter((p): p is string => p !== null).join(" and ");
	return `Mappings read one source at a time. When you save, ${what}. This happens at once, for every member.`;
}

/** The switch confirmation's primary button: it names the effect, never "Confirm". */
export function switchConfirmLabel(preview: GroupSourceSwitchPreview): string {
	const verb = preview.to === "none" ? "Turn off" : "Switch";
	if (preview.teamsLosingPeople === 0) return preview.to === "none" ? "Turn group mapping off" : "Switch source";
	const emptied = emptiedTeams(preview).length;
	if (emptied === preview.teamsLosingPeople) return `${verb} and empty ${teamsPhrase(emptied)}`;
	return `${verb} and take ${peoplePhrase(preview.peopleTakenOff)} off ${teamsPhrase(preview.teamsLosingPeople)}`;
}

/** The tick a switch that takes people off a team needs. */
export function switchTick(preview: GroupSourceSwitchPreview): string {
	return `I understand ${peoplePhrase(preview.peopleTakenOff)} will be taken off ${teamsPhrase(preview.teamsLosingPeople)}.`;
}

/** One team line of the switch warning: "Emptied: 9 people taken off", "3 put on, 1 taken off". */
export function switchTeamEffect(team: SourceSwitchTeam): string {
	if (team.wouldRemove > 0 && team.emptied) return `Emptied: ${peoplePhrase(team.wouldRemove)} taken off`;
	const parts: string[] = [];
	if (team.wouldAdd > 0) parts.push(`${team.wouldAdd} put on`);
	if (team.wouldRemove > 0) parts.push(`${team.wouldRemove} taken off`);
	return parts.length > 0 ? capitalize(parts.join(", ")) : "Nobody moves";
}

/** One role line of the switch warning, for a mapping that stops or starts. */
export function switchRoleEffect(role: SourceSwitchRole, stopping: boolean): string {
	if (stopping) {
		return role.people > 0 ? `${peoplePhrase(role.people)} go back to their earlier role` : "Nobody's role changes";
	}
	return role.people > 0 ? `${peoplePhrase(role.people)} become ${roleLabel(role.role)}` : "Applies to nobody yet";
}

/** The heading over the mappings that stop applying. */
export function stoppingHeading(preview: GroupSourceSwitchPreview): string {
	const n = preview.stopping.teams.length + preview.stopping.roles.length;
	const from = kindOfSource(preview.from);
	return `Stops applying · ${mappingsPhrase(n)} on ${from === "scim" ? "SCIM groups" : "claim groups"}`;
}

/** The heading over the mappings that start applying. */
export function startingHeading(preview: GroupSourceSwitchPreview): string {
	const n = preview.starting.teams.length + preview.starting.roles.length;
	const to = kindOfSource(preview.to);
	return `Starts applying · ${mappingsPhrase(n)} on ${to === "scim" ? "SCIM groups" : "claim groups"}`;
}

/** What is kept, said under the switch warning. */
export const SWITCH_KEPT =
	"Owners stay on every team and keep their role. The mappings themselves are kept: switch back and they apply again.";

// ── Linking a team (#8651 Q8, Q11) ───────────────────────────────────────────────────────────────

/** The link-team dialog's lead. */
export const LINK_LEAD =
	"A linked team's members are exactly the group's members, kept in step by your identity provider. Nobody can add or remove people by hand while it is linked. Owners stay.";

/** The summary line of a link preview. */
export function linkSummary(teamName: string, adds: number, removes: number): string {
	if (adds === 0 && removes === 0) return `Nobody moves: everyone on ${teamName} is in the group.`;
	const parts: string[] = [];
	if (adds > 0) parts.push(`${peoplePhrase(adds)} put on ${teamName}`);
	if (removes > 0) parts.push(`${removes} taken off`);
	return `${parts.join(", ")}. Everyone else stays.`;
}

/** The tick a link that takes people off the team needs, naming them when there are few. */
export function linkTick(teamName: string, removals: readonly { name: string | null; email: string }[]): string {
	if (removals.length <= 3) {
		return `Take ${joinPhrase(
			removals.map((p) => p.name ?? p.email),
			"and",
		)} off ${teamName}.`;
	}
	return `Take all ${removals.length} off ${teamName}.`;
}

/** The link confirm's primary button. */
export function linkConfirmLabel(removes: number): string {
	return removes > 0 ? `Link and take ${removes} off` : "Link team";
}

/** The warning when the group has nobody in it yet (Q8: warn, never refuse). */
export function emptyGroupWarning(group: string, kind: "claim" | "scim", teamName: string): string {
	if (kind === "scim") {
		return `Your identity provider has pushed nobody into “${group}”. Linking now takes everyone but owners off ${teamName} until it does.`;
	}
	return (
		`Nobody is in “${group}” yet, as far as Alethia knows. Claim groups fill as people sign in. Linking now takes everyone ` +
		`but owners off ${teamName} until they sign in again with the group. Link after your team has signed in once, or ` +
		"switch to SCIM, which knows the group's members straight away."
	);
}

/** The removal advice under the "Taken off the team" list. */
export function removalAdvice(group: string): string {
	return `They lose what the team gives them. To keep them, add them to ${group} in your identity provider first, then preview again.`;
}

// ── Removing ─────────────────────────────────────────────────────────────────────────────────────

/** The remove-link confirmation's title. */
export function linkRemovalTitle(teamName: string, group: string): string {
	return `Remove the link between ${teamName} and “${group}”?`;
}

/** The remove-link confirmation's description. */
export function linkRemovalDescription(teamName: string, people: number): string {
	return (
		`Everyone on ${teamName} except owners is taken off the team: ${peoplePhrase(people)}. They lose what the team ` +
		"gave them. After that the team is edited by hand, and you can link it again. Removing the link does not change " +
		"the group in your identity provider."
	);
}

/** The remove-link confirmation's primary button. */
export function linkRemovalLabel(people: number): string {
	return people > 0 ? `Remove link and take ${people} off` : "Remove link";
}

/** The remove-role-mapping confirmation's title. */
export function roleMappingRemovalTitle(group: string, role: IdpMappedMemberRole): string {
	return `Remove “${group} → ${roleLabel(role)}”?`;
}

/** The remove-role-mapping confirmation's description. */
export function roleMappingRemovalDescription(role: IdpMappedMemberRole, people: number): string {
	return (
		`The ${peoplePhrase(people)} this mapping made ${roleLabel(role)} go back to the role they had before, unless another ` +
		"mapping still applies to them. Owners are not affected."
	);
}

/** The delete-claim-group confirmation's title. */
export function claimGroupDeletionTitle(label: string): string {
	return `Delete claim group “${label}”?`;
}

/** The delete-claim-group confirmation's description. */
export function claimGroupDeletionDescription(mappings: number): string {
	if (mappings === 0) return "No mapping reads it. Nobody's access changes.";
	return (
		`${mappingsPhrase(mappings)} ${mappings === 1 ? "reads" : "read"} this group. They are removed first, and what they ` +
		"gave is undone. The group in your identity provider is not touched. To map it again, add the value again."
	);
}

/** The delete-claim-group confirmation's primary button. */
export function claimGroupDeletionLabel(mappings: number): string {
	return mappings > 0 ? `Delete group and ${mappingsPhrase(mappings)}` : "Delete group";
}

// ── Results ──────────────────────────────────────────────────────────────────────────────────────

/** What re-applying the mappings changed, as the toast says it. */
export function reconcileSummary(r: { members: number; teamsAdded: number; teamsRemoved: number; rolesSet: number }): string {
	const parts: string[] = [];
	if (r.teamsAdded > 0) parts.push(`${r.teamsAdded} put on teams`);
	if (r.teamsRemoved > 0) parts.push(`${r.teamsRemoved} taken off`);
	if (r.rolesSet > 0) parts.push(`${r.rolesSet} ${r.rolesSet === 1 ? "role" : "roles"} set`);
	const lead = `Applied to ${r.members} ${r.members === 1 ? "member" : "members"}`;
	return parts.length > 0 ? `${lead}: ${parts.join(" · ")}.` : `${lead}. Nothing changed.`;
}

// ── The missing groups claim (#8651 Q6) ─────────────────────────────────────────────────────────

/** The notice over the claim groups when recent sign-ins carried no groups claim. */
export function claimMissingNotice(count: number, days: number): string {
	const n = count === 1 ? "1 sign-in" : `${count} sign-ins`;
	return (
		`${n} carried no groups claim in the last ${days} days. Those people got no groups, so mappings took away the teams ` +
		"and roles they gave. Microsoft Entra ID leaves the claim out past 150 groups (SAML) or 200 (OIDC): assign only " +
		"the groups you map to the app, or filter the claim."
	);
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

/** The reason a linked team's roster controls are disabled. */
export function managedTeamReason(group: string | null): string {
	const where = group ? `Add or remove people in ${group} there.` : "Change the group there.";
	return `Its members are managed by your identity provider. ${where} Unlink the team to edit it here.`;
}

/** A member's linked-team chip tooltip. */
export function managedTeamChipTitle(team: string, group: string | null): string {
	return group
		? `On ${team} because of the group ${group} in your identity provider.`
		: `On ${team} because of a group in your identity provider.`;
}

/** The reason a mapped member's role select is disabled. */
export function managedRoleReason(groups: readonly string[]): string {
	const through = groups.length === 0 ? "a group mapping" : `the group ${joinPhrase(groups, "and")}`;
	return (
		`Set by your identity provider through ${through}. Change the group there, or remove the mapping in Single ` +
		"sign-on › Group mapping. A change made here would be set back at the next sign-in or daily sync."
	);
}

/** The line under a mapped member's role. */
export function managedRoleLine(groups: readonly string[]): string {
	return groups.length === 0 ? "From an IdP group" : `From IdP group ${joinPhrase(groups, "and")}`;
}

/** The owner's line on a linked team (#8651 Q11). */
export const OWNER_ON_LINKED_TEAM = "Owner: stays while linked, whatever the group says";

/** "Platform engineers" → "Platform engineers" — capitalises the first letter of a sentence. */
function capitalize(text: string): string {
	return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1);
}
