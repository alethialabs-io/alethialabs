// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E6-UI (#8651) — the words the Group mapping section, its confirmations, the Teams and Members
// marks and the approval sheet share. Each sentence is the design's (management
// design/group-mapping-2026-12-05); a button names its effect, never "Confirm".

import { describe, expect, it } from "vitest";
import {
	claimGroupDeletionLabel,
	claimMissingActivityHref,
	linkConfirmLabel,
	linkSummary,
	linkTick,
	linkRemovalLabel,
	managedRoleLine,
	managedRoleReason,
	managedTeamReason,
	mappingApplies,
	notAppliedReason,
	reconcileSummary,
	switchConfirmLabel,
	switchNeedsConfirm,
	switchTeamEffect,
	switchTick,
	switchTitle,
} from "@/components/settings/sso-group-mapping/group-mapping-copy";
import type { GroupSourceSwitchPreview, SourceSwitchTeam } from "@/lib/rpc/procedures/sso-group-mapping";

/** One linked team of a switch preview. */
function team(over: Partial<SourceSwitchTeam> = {}): SourceSwitchTeam {
	return {
		mappingId: "m",
		teamId: "t",
		teamName: "Platform",
		group: "Platform engineers",
		sourceKind: "claim",
		wouldRemove: 9,
		wouldAdd: 0,
		emptied: true,
		...over,
	};
}

/** A switch preview from the SSO claim; `over` applied. */
function preview(over: Partial<GroupSourceSwitchPreview> = {}): GroupSourceSwitchPreview {
	return {
		from: "sso_claim",
		to: "scim",
		stopping: { teams: [team(), team({ mappingId: "m2", teamName: "SRE on-call", wouldRemove: 4 })], roles: [] },
		starting: { teams: [], roles: [] },
		peopleTakenOff: 13,
		teamsLosingPeople: 2,
		rolesRestored: 3,
		rolesSet: 0,
		...over,
	};
}

describe("the source switch", () => {
	it("names the effect on its button: emptying, or taking people off", () => {
		expect(switchConfirmLabel(preview())).toBe("Switch and empty 2 teams");
		expect(switchConfirmLabel(preview({ to: "none" }))).toBe("Turn off and empty 2 teams");
		const partial = preview({ stopping: { teams: [team({ emptied: false, wouldRemove: 2 })], roles: [] }, peopleTakenOff: 2, teamsLosingPeople: 1 });
		expect(switchConfirmLabel(partial)).toBe("Switch and take 2 people off 1 team");
		expect(switchConfirmLabel(preview({ stopping: { teams: [], roles: [] }, peopleTakenOff: 0, teamsLosingPeople: 0 }))).toBe(
			"Switch source",
		);
	});

	it("titles a switch to None as turning group mapping off", () => {
		expect(switchTitle(preview())).toBe("Switch the group source to SCIM?");
		expect(switchTitle(preview({ to: "none" }))).toBe("Turn group mapping off?");
	});

	it("asks for a tick naming how many people leave how many teams", () => {
		expect(switchTick(preview())).toBe("I understand 13 people will be taken off 2 teams.");
	});

	it("says what happens to each team", () => {
		expect(switchTeamEffect(team())).toBe("Emptied: 9 people taken off");
		expect(switchTeamEffect(team({ emptied: false, wouldAdd: 3, wouldRemove: 1 }))).toBe("3 put on, 1 taken off");
		expect(switchTeamEffect(team({ emptied: false, wouldAdd: 0, wouldRemove: 0 }))).toBe("Nobody moves");
	});

	it("needs no confirmation when no mapping stops or starts and nobody leaves a team", () => {
		expect(switchNeedsConfirm(preview())).toBe(true);
		expect(
			switchNeedsConfirm(preview({ stopping: { teams: [], roles: [] }, peopleTakenOff: 0, teamsLosingPeople: 0 })),
		).toBe(false);
	});
});

describe("linking and removing", () => {
	it("the link confirm carries the number taken off, and the tick names few people", () => {
		expect(linkConfirmLabel(2)).toBe("Link and take 2 off");
		expect(linkConfirmLabel(0)).toBe("Link team");
		expect(linkTick("Platform", [{ name: "Marta Silva", email: "m@a" }, { name: null, email: "tom@contractor.io" }])).toBe(
			"Take Marta Silva and tom@contractor.io off Platform.",
		);
		const many = Array.from({ length: 5 }, (_, i) => ({ name: `P${i}`, email: `p${i}@a` }));
		expect(linkTick("Finance", many)).toBe("Take all 5 off Finance.");
		expect(linkSummary("Platform", 3, 2)).toBe("3 people put on Platform, 2 taken off. Everyone else stays.");
		expect(linkSummary("Data", 0, 0)).toBe("Nobody moves: everyone on Data is in the group.");
	});

	it("the removal buttons say what they undo", () => {
		expect(linkRemovalLabel(9)).toBe("Remove link and take 9 off");
		expect(linkRemovalLabel(0)).toBe("Remove link");
		expect(claimGroupDeletionLabel(2)).toBe("Delete group and 2 mappings");
		expect(claimGroupDeletionLabel(0)).toBe("Delete group");
	});
});

describe("status and marks", () => {
	it("a mapping applies only when its group is the source's kind", () => {
		const claim = { source: { kind: "claim" as const, claimGroupId: "g", label: "x", claimValue: "x" } };
		expect(mappingApplies(claim, "sso_claim")).toBe(true);
		expect(mappingApplies(claim, "scim")).toBe(false);
		expect(mappingApplies(claim, "none")).toBe(false);
		expect(notAppliedReason("scim")).toBe("The source is the SCIM");
		expect(notAppliedReason("none")).toBe("No group source is chosen");
	});

	it("names the group where the identity provider's hand shows", () => {
		expect(managedTeamReason("Platform engineers")).toBe(
			"Its members are managed by your identity provider. Add or remove people in Platform engineers there. Unlink the team to edit it here.",
		);
		expect(managedRoleLine(["Platform admins"])).toBe("From IdP group Platform admins");
		expect(managedRoleReason(["Platform admins"])).toMatch(/^Set by your identity provider through the group Platform admins\./);
	});

	it("reads a reconcile summary as the toast says it", () => {
		expect(reconcileSummary({ members: 42, teamsAdded: 3, teamsRemoved: 1, rolesSet: 2 })).toBe(
			"Applied to 42 members: 3 put on teams · 1 taken off · 2 roles set.",
		);
		expect(reconcileSummary({ members: 1, teamsAdded: 0, teamsRemoved: 0, rolesSet: 0 })).toBe("Applied to 1 member. Nothing changed.");
	});

	it("links to the refused single sign-on events in Activity", () => {
		expect(claimMissingActivityHref("acme")).toBe(
			"/acme/~/settings/activity?eventTokens=type%3Asso_provider%2Cresult%3Adeny",
		);
	});
});
