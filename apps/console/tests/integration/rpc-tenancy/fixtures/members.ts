// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `members.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, hasItem, hasRow, numberField, withoutSynthesizedClock } from "../kit";

/** The `members.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "members",
	fixtures: {
		// The people & access reads (#6129). Members, teams and the invite context answer any member;
		// roles and grants answer `member:view`, which the caller U (a viewer) holds. X has three members
		// (U, V, W), Y two (U, W); the community personal scope has the caller alone.
		"members.page": {
			kind: "org-scoped",
			input: {},
			// A keyset page since #7490: every row carries the read's own `asOf`, and the personal scope's
			// synthesized owner is "active now".
			withoutClock: (out) => {
				const rows = field(out, "rows");
				return {
					...Object(out),
					rows: Array.isArray(rows) ? rows.map((r: unknown) => ({ ...Object(withoutSynthesizedClock(r)), asOf: null })) : rows,
				};
			},
			markers: (out) => {
				const rows = field(out, "rows");
				const n = Array.isArray(rows) ? rows.filter((r: unknown) => field(r, "kind") === "member").length : -1;
				return { x: n === 3, y: n === 2 };
			},
		},
		"members.list": {
			kind: "org-scoped",
			input: undefined,
			// The personal scope's synthesized owner is "active now".
			withoutClock: (out) => (Array.isArray(out) ? out.map(withoutSynthesizedClock) : out),
			markers: (out) => ({ x: Array.isArray(out) && out.length === 3, y: Array.isArray(out) && out.length === 2 }),
		},
		"members.gate": {
			// Both seeded orgs are on the same live Team plan (#6118), so the gate's answer is the SAME at
			// X and Y by construction; what is asserted is that the address — never the session — decides
			// it, and that a non-member of Y is refused. It is not a claim that the gate ignores the org.
			kind: "not-org-scoped",
			reason: "both seeded orgs are on the same live plan, so their gates are identical",
			input: undefined,
		},
		"members.inviteContext": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => {
				const emails = field(out, "existingEmails");
				const n = Array.isArray(emails) ? emails.length : -1;
				return { x: n === 3, y: n === 2 };
			},
		},
		"members.teams": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasRow(out, s.teamX), y: hasRow(out, s.teamY) }),
		},
		"members.roles": {
			kind: "org-scoped",
			input: {},
			// A keyset page since #7490: the seeded custom roles are among its `rows`.
			markers: (out, s) => ({ x: hasRow(out, s.roleX), y: hasRow(out, s.roleY) }),
		},
		"members.roleCatalog": {
			// The built-in viewer's distinct-user grant count IS the org's marker: U and V in X, U in Y.
			kind: "org-scoped",
			input: undefined,
			markers: (out) => {
				const builtin = field(out, "builtin");
				const viewer = Array.isArray(builtin) ? builtin.find((r: unknown) => field(r, "name") === "viewer") : undefined;
				const n = numberField(viewer, "grantCount");
				return { x: n === 2, y: n === 1 };
			},
		},
		"members.grants": {
			kind: "org-scoped",
			input: {},
			// Each row's `asOf` is the read's own instant — what "Granted … ago" is computed against.
			withoutClock: (out) => {
				const rows = field(out, "rows");
				return { ...Object(out), rows: Array.isArray(rows) ? rows.map((r: unknown) => ({ ...Object(r), asOf: null })) : rows };
			},
			markers: (out, s) => {
				const rows = field(out, "rows");
				const names = (id: string) => Array.isArray(rows) && rows.some((r: unknown) => field(r, "principalId") === id);
				return { x: names(s.teamX), y: names(s.teamY) };
			},
		},
		"members.grantOptions": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasItem(out, "principals", s.teamX), y: hasItem(out, "principals", s.teamY) }),
		},
	},
};
