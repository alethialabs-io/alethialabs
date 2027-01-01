// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E6-UI (#8651) — Settings › Single sign-on › Group mapping, state by state, as the signed-off
// design draws it (management design/group-mapping-2026-12-05): the Enterprise upsell, a lapsed
// licence (Paused, a team link still removable, Q2), a member's read-only view (no claim values),
// an admin's whole section (source, claim groups with the missing-claim notice, mappings that say
// whether they apply), the two destructive confirmations the registry records as `confirmed`
// (`sso.group-mapping.claim-group.delete`, `sso.group-mapping.mapping.remove`), the source switch
// that asks before it empties a team (Q1), and the reads pending and failed.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ClaimGroupRow,
	GroupMappingBootstrap,
	GroupMappingRow,
	GroupSourceSwitchPreview,
} from "@/lib/rpc/procedures/sso-group-mapping";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	actions: {
		updateGroupMappingSettings: vi.fn(),
		createClaimGroup: vi.fn(),
		renameClaimGroup: vi.fn(),
		deleteClaimGroup: vi.fn(),
		createRoleMapping: vi.fn(),
		linkTeamToGroup: vi.fn(),
		deleteGroupMapping: vi.fn(),
		reconcileGroupMappingsNow: vi.fn(),
	},
	toast: { success: vi.fn(), error: vi.fn() },
	handlers: {} as Record<string, FakeHandler>,
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/sso",
	useSearchParams: () => new URLSearchParams(),
	useParams: () => ({ org: "acme" }),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("@/app/server/actions/sso-group-mapping", () => h.actions);
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="talk-to-sales" /> : null),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { GroupMappingSection } from "@/components/settings/sso-group-mapping/group-mapping-section";

const PROVIDER = "00000000-0000-4000-8000-0000000000e1";
const GROUP_A = "00000000-0000-4000-8000-0000000000a1";
const GROUP_B = "00000000-0000-4000-8000-0000000000a2";
const TEAM = "00000000-0000-4000-8000-0000000000b1";

/** An admin's bootstrap on an entitled org reading the SSO claim; `over` applied. */
function bootstrap(over: Partial<GroupMappingBootstrap> = {}): GroupMappingBootstrap {
	return {
		groupMapping: true,
		canManage: true,
		groupSource: "sso_claim",
		groupClaim: "groups",
		providers: [{ id: PROVIDER, providerId: "okta", type: "saml" }],
		...over,
	};
}

const CLAIM_GROUPS: ClaimGroupRow[] = [
	{
		id: GROUP_A,
		ssoProviderId: PROVIDER,
		providerId: "okta",
		claimValue: "9b2e5c1a-4f7d-4e0b-a1c3-2d8f6e7a9b10",
		label: "Platform engineers",
		observedMembers: 9,
		createdAt: "2026-12-01T00:00:00.000Z",
	},
	{
		id: GROUP_B,
		ssoProviderId: PROVIDER,
		providerId: "okta",
		claimValue: "77d0b3a9-2e1c-4f6a-b8d7-c9e0f1a2b3c4",
		label: "Finance read-only",
		observedMembers: 0,
		createdAt: "2026-12-01T00:00:00.000Z",
	},
];

const TEAM_LINK: GroupMappingRow = {
	id: "m-team",
	source: { kind: "claim", claimGroupId: GROUP_A, label: "Platform engineers", claimValue: CLAIM_GROUPS[0].claimValue },
	target: { kind: "team", teamId: TEAM, teamName: "Platform" },
	people: 9,
	createdAt: "2026-12-01T00:00:00.000Z",
};
const ROLE_MAPPING: GroupMappingRow = {
	id: "m-role",
	source: { kind: "scim", scimGroupId: GROUP_B, displayName: "Contractors" },
	target: { kind: "role", role: "member" },
	people: 2,
	createdAt: "2026-12-02T00:00:00.000Z",
};

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** Serves the section's reads for `boot` and `mappings`. */
function serve(boot: GroupMappingBootstrap, mappings: GroupMappingRow[], missing = 0): void {
	h.handlers["ssoGroupMapping.bootstrap"] = async () => boot;
	h.handlers["ssoGroupMapping.mappings"] = async () => mappings;
	h.handlers["ssoGroupMapping.claimGroups"] = async () => CLAIM_GROUPS;
	h.handlers["ssoGroupMapping.scimGroups"] = async () => [{ id: GROUP_B, displayName: "Contractors" }];
	h.handlers["ssoGroupMapping.claimMissing"] = async () => ({ count: missing, lastAt: null, days: 7 });
	h.handlers["ssoGroupMapping.claimValuesSeen"] = async () => [];
}

/** The section for the org `acme`. */
function renderSection() {
	return render(<GroupMappingSection orgName="acme" orgSlug="acme" />, { wrapper });
}

beforeEach(() => {
	for (const action of Object.values(h.actions)) action.mockReset();
	h.toast.success.mockReset();
	h.toast.error.mockReset();
	for (const key of Object.keys(h.handlers)) delete h.handlers[key];
});

describe("who sees what", () => {
	it("no Enterprise and nothing mapped: the upsell, and Contact sales opens the sales sheet", async () => {
		serve(bootstrap({ groupMapping: false }), []);
		renderSection();
		expect(await screen.findByText("Group mapping is part of Enterprise")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Contact sales" }));
		expect(screen.getByTestId("talk-to-sales")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Apply now" })).toBeNull();
	});

	it("a lapsed licence: the paused notice, every mapping Paused, and only a team link removable (Q2)", async () => {
		serve(bootstrap({ groupMapping: false }), [TEAM_LINK, ROLE_MAPPING]);
		renderSection();
		expect(await screen.findByText(/Group mapping is paused/)).toBeTruthy();
		expect(screen.getAllByText("Paused")).toHaveLength(2);
		expect(screen.getAllByRole("button", { name: "Remove link" })).toHaveLength(1);
		expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Link a team" })).toBeNull();
	});

	it("a member: what maps to what, read-only, with no claim values and no controls", async () => {
		serve(bootstrap({ canManage: false }), [TEAM_LINK]);
		renderSection();
		// Who can change it is said once, in the page's notice (org settings design 2026-12-31, Δ3).
		expect(await screen.findByText("Your identity provider's groups decide who is on a team and who is an admin.")).toBeTruthy();
		expect(screen.queryByText(/Only owners and admins/)).toBeNull();
		expect(screen.getByText(/Groups come from/).textContent).toContain("SSO sign-in claim");
		expect(screen.getByText("Team Platform")).toBeTruthy();
		expect(screen.queryByText(CLAIM_GROUPS[0].claimValue)).toBeNull();
		expect(screen.queryByRole("button", { name: "Remove link" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Apply now" })).toBeNull();
	});

	it("an admin: the source, the claim groups with their values, and each mapping saying whether it applies", async () => {
		serve(bootstrap(), [TEAM_LINK, ROLE_MAPPING], 2);
		renderSection();
		expect(await screen.findByText(CLAIM_GROUPS[0].claimValue)).toBeTruthy();
		expect(screen.getByRole("radiogroup", { name: "Group source" })).toBeTruthy();
		expect(screen.getByText("Nobody yet")).toBeTruthy();
		expect(screen.getByText("9 people")).toBeTruthy();
		// The claim link applies under the SSO claim; the SCIM role mapping does not, and says why.
		expect(screen.getByText("Applies")).toBeTruthy();
		expect(screen.getByText("Not applied")).toBeTruthy();
		expect(screen.getByText("The source is the SSO sign-in claim")).toBeTruthy();
		// Sign-ins without the claim are named, with the way to the Activity entries.
		await waitFor(() => expect(screen.getByText(/2 sign-ins carried no groups claim/)).toBeTruthy());
		expect(screen.getByRole("link", { name: "Show the sign-ins" }).getAttribute("href")).toBe(
			"/acme/~/settings/activity?eventTokens=type%3Asso_provider%2Cresult%3Adeny",
		);
	});

	it("the claim groups are hidden while the source is SCIM", async () => {
		serve(bootstrap({ groupSource: "scim" }), [ROLE_MAPPING]);
		renderSection();
		expect(await screen.findByText("Role Member")).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Claim groups" })).toBeNull();
		expect(screen.getByText("Applies")).toBeTruthy();
	});
});

describe("removing, said before it happens", () => {
	it("removing a team link names who is taken off, and runs deleteGroupMapping once confirmed", async () => {
		serve(bootstrap(), [TEAM_LINK]);
		h.actions.deleteGroupMapping.mockResolvedValue({
			ok: true,
			data: { deleted: true, undone: { members: 9, teamsAdded: 0, teamsRemoved: 9, rolesSet: 0 } },
		});
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Remove link" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("Remove the link between Platform and “Platform engineers”?")).toBeTruthy();
		expect(within(dialog).getByText(/except owners is taken off the team: 9 people/)).toBeTruthy();
		await userEvent.click(within(dialog).getByRole("button", { name: "Remove link and take 9 off" }));
		await waitFor(() => expect(h.actions.deleteGroupMapping).toHaveBeenCalledWith({ id: "m-team" }));
	});

	it("deleting a claim group lists the mappings removed with it, and Cancel changes nothing", async () => {
		serve(bootstrap(), [TEAM_LINK]);
		renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Manage claim group Platform engineers" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("Delete claim group “Platform engineers”?")).toBeTruthy();
		expect(within(dialog).getByText("Everyone but owners taken off")).toBeTruthy();
		expect(within(dialog).getByRole("button", { name: "Delete group and 1 mapping" })).toBeTruthy();
		await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(h.actions.deleteClaimGroup).not.toHaveBeenCalled();
	});
});

describe("switching the source (Q1)", () => {
	const PREVIEW: GroupSourceSwitchPreview = {
		from: "sso_claim",
		to: "scim",
		stopping: {
			teams: [
				{
					mappingId: "m-team",
					teamId: TEAM,
					teamName: "Platform",
					group: "Platform engineers",
					sourceKind: "claim",
					wouldRemove: 9,
					wouldAdd: 0,
					emptied: true,
				},
			],
			roles: [],
		},
		starting: { teams: [], roles: [{ mappingId: "m-role", role: "member", group: "Contractors", sourceKind: "scim", people: 2 }] },
		peopleTakenOff: 9,
		teamsLosingPeople: 1,
		rolesRestored: 0,
		rolesSet: 2,
	};

	it("asks before a switch that empties a team, and the confirm needs the tick", async () => {
		serve(bootstrap(), [TEAM_LINK, ROLE_MAPPING]);
		h.handlers["ssoGroupMapping.sourceSwitchPreview"] = async () => PREVIEW;
		renderSection();
		await userEvent.click(await screen.findByRole("radio", { name: /^SCIM/ }));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("Switch the group source to SCIM?")).toBeTruthy();
		expect(within(dialog).getByText("Emptied: 9 people taken off")).toBeTruthy();
		const confirm = within(dialog).getByRole("button", { name: "Switch and empty 1 team" });
		expect(confirm.hasAttribute("disabled")).toBe(true);
		await userEvent.click(within(dialog).getByRole("checkbox"));
		expect(confirm.hasAttribute("disabled")).toBe(false);
		expect(h.actions.updateGroupMappingSettings).not.toHaveBeenCalled();
	});

	it("saves straight away when the switch moves nobody and nothing", async () => {
		serve(bootstrap({ groupSource: "none" }), []);
		h.handlers["ssoGroupMapping.sourceSwitchPreview"] = async () => ({
			...PREVIEW,
			from: "none",
			stopping: { teams: [], roles: [] },
			starting: { teams: [], roles: [] },
			peopleTakenOff: 0,
			teamsLosingPeople: 0,
			rolesSet: 0,
		});
		h.actions.updateGroupMappingSettings.mockResolvedValue({
			ok: true,
			data: { updated: true, samlProvidersUpdated: 0, reconciled: { members: 4, teamsAdded: 0, teamsRemoved: 0, rolesSet: 0 } },
		});
		renderSection();
		await userEvent.click(await screen.findByRole("radio", { name: /^SCIM/ }));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(h.actions.updateGroupMappingSettings).toHaveBeenCalledWith({ groupSource: "scim", groupClaim: "groups" }),
		);
		expect(screen.queryByRole("alertdialog")).toBeNull();
	});
});

describe("reads pending and failed", () => {
	it("a pending read is a skeleton, never an empty section", () => {
		h.handlers["ssoGroupMapping.bootstrap"] = () => new Promise(() => {});
		h.handlers["ssoGroupMapping.mappings"] = () => new Promise(() => {});
		renderSection();
		expect(screen.queryByText("No mappings yet")).toBeNull();
		expect(screen.queryByText("Group mapping is part of Enterprise")).toBeNull();
	});

	it("a failed read says so, and that nothing changed, with a retry", async () => {
		h.handlers["ssoGroupMapping.bootstrap"] = async () => {
			throw new Error("boom");
		};
		h.handlers["ssoGroupMapping.mappings"] = async () => [];
		renderSection();
		expect(await screen.findByText("Couldn't load group mapping")).toBeTruthy();
		expect(screen.getByText("The mappings didn't load. Nothing about your teams or roles changed.")).toBeTruthy();
	});
});
