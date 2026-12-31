// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `proposals.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, identityOf, projectOf, regionOf } from "../kit";

/** The `proposals.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "proposals",
	fixtures: {
		// The board's proposal read (#6874) is addressed by the project: the addressed org's project answers
		// the proposal open on it; another org's project is invisible under RLS and answers none.
		"proposals.forProject": {
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org) }),
			reveals: (out, s, org) => field(field(out, "proposal"), "proposal_id") === (org === "x" ? s.proposalX : s.proposalY),
		},
		// The create screen's proposal (GIT-A2) is addressed by its scans: the addressed org's pending scan
		// answers a scanning proposal; another org's scan is not the reader's and answers none.
		"proposals.fromScans": {
			kind: "by-id",
			input: (s, org) => ({ jobIds: [org === "x" ? s.scanJobX : s.scanJobY] }),
			reveals: (out) => field(out, "state") === "scanning",
		},
		// The list-price comparison is addressed by its scans, as the proposal is: the addressed org's pending
		// scan answers that it is still running; another org's is not the reader's and answers not found.
		"proposals.compare": {
			kind: "by-id",
			input: (s, org) => ({ jobIds: [org === "x" ? s.scanJobX : s.scanJobY] }),
			reveals: (out) => field(out, "status") === "PENDING",
		},
		// One proposal by id (Describe it, after a reload): the addressed org's proposal answers itself;
		// another org's is invisible under RLS and answers none.
		"proposals.byId": {
			kind: "by-id",
			input: (s, org) => ({ proposalId: org === "x" ? s.proposalX : s.proposalY }),
			reveals: (out, s, org) => field(out, "proposal_id") === (org === "x" ? s.proposalX : s.proposalY),
		},
		// Pricing a proposal on an account (GIT-A2) is addressed by the proposal: the addressed org's one is
		// found (still scanning, so not ready to price); another org's is invisible under RLS, `not_found`.
		"proposals.price": {
			kind: "by-id",
			input: (s, org) => ({
				proposal_id: org === "x" ? s.proposalX : s.proposalY,
				identity_id: identityOf(s, org),
				region: regionOf(org),
			}),
			reveals: (out) => field(out, "reason") === "not_ready",
		},
	},
};
