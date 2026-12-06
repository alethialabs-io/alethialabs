// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E6-UI (#8651 Q12) — approving an agent's `request_group_mapping_change` shows the same preview
// the console's own Save or Link shows: the source-switch warning for `set_source`, and who a
// `link_team` puts on and takes off, with the stale case said before the approver clicks. Every other
// change, and every other feature, shows no preview.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler> }));

vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});

import {
	GroupMappingApprovalPreview,
	previewedGroupMappingChange,
} from "@/components/settings/sso-group-mapping/approval-preview";

const TEAM = "00000000-0000-4000-8000-0000000000b1";
const GROUP = "00000000-0000-4000-8000-0000000000a1";
const MARTA = "00000000-0000-4000-8000-0000000000d1";
const TOM = "00000000-0000-4000-8000-0000000000d2";

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
	for (const key of Object.keys(h.handlers)) delete h.handlers[key];
});

describe("which requests show a preview", () => {
	it("a group-mapping source change or team link does; anything else does not", () => {
		expect(previewedGroupMappingChange("group_mapping", { action: "set_source", groupSource: "scim", groupClaim: "groups" })).toEqual({
			action: "set_source",
			groupSource: "scim",
			groupClaim: "groups",
		});
		expect(
			previewedGroupMappingChange("group_mapping", {
				action: "link_team",
				teamId: TEAM,
				source: { kind: "claim", claimGroupId: GROUP },
				confirmRemovals: [MARTA],
			})?.action,
		).toBe("link_team");
		expect(previewedGroupMappingChange("group_mapping", { action: "reconcile" })).toBeNull();
		expect(previewedGroupMappingChange("sso_policy", { action: "set_source", groupSource: "scim", groupClaim: "groups" })).toBeNull();
	});
});

describe("the preview an approver sees", () => {
	it("a source switch: what stops applying, and who leaves which team", async () => {
		h.handlers["ssoGroupMapping.sourceSwitchPreview"] = async () => ({
			from: "sso_claim",
			to: "scim",
			stopping: {
				teams: [
					{ mappingId: "m", teamId: TEAM, teamName: "Platform", group: "Platform engineers", sourceKind: "claim", wouldRemove: 9, wouldAdd: 0, emptied: true },
				],
				roles: [],
			},
			starting: { teams: [], roles: [] },
			peopleTakenOff: 9,
			teamsLosingPeople: 1,
			rolesRestored: 0,
			rolesSet: 0,
		});
		render(<GroupMappingApprovalPreview change={{ action: "set_source", groupSource: "scim", groupClaim: "groups" }} />, { wrapper });
		expect(await screen.findByText("Emptied: 9 people taken off")).toBeTruthy();
		expect(screen.getByText(/Stops applying · 1 mapping on claim groups/)).toBeTruthy();
	});

	it("a team link whose removals changed since the agent's preview says approving will be refused", async () => {
		h.handlers["ssoGroupMapping.linkTeamPreview"] = async () => ({
			teamId: TEAM,
			alreadyLinked: false,
			wouldRemove: [
				{ userId: MARTA, name: "Marta Silva", email: "marta@acme.com" },
				{ userId: TOM, name: "Tom Becker", email: "tom@contractor.io" },
			],
			wouldAdd: [],
			groupMembers: 3,
		});
		render(
			<GroupMappingApprovalPreview
				change={{ action: "link_team", teamId: TEAM, source: { kind: "claim", claimGroupId: GROUP }, confirmRemovals: [MARTA] }}
			/>,
			{ wrapper },
		);
		expect(await screen.findByText(/approving will be refused/)).toBeTruthy();
		expect(screen.getByText("Taken off the team · 2")).toBeTruthy();
		// The person the agent did not preview is marked as new.
		expect(screen.getByText("New")).toBeTruthy();
	});
});
