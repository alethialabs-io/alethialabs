// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `projects.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, projectNameOf, projectOf } from "../kit";

/** The `projects.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "projects",
	fixtures: {
		"projects.linkedGitProviders": {
			// The git accounts linked to the CALLER's login (Better Auth's account rows): a property of
			// the person, so the same at every org address. With no session cookie here the reader sees
			// no signed-in person and answers [] at both — the claim is only that the address does not
			// change it.
			kind: "not-org-scoped",
			reason: "the caller's own linked git accounts, which belong to the person, not to an org",
			input: undefined,
		},
		// The scan reads are addressed by a SCAN job's id (an ANALYZE_REPO job; any other kind answers
		// NOT_FOUND) and read it under RLS and the jobs visibility rule. The seeded scans carry no repo
		// digest, so the addressed org's answers PENDING (and never reaches the model inference) and the
		// other org's answers NOT_FOUND — the reveal is "this scan was found".
		"projects.scanStatus": {
			kind: "by-id",
			input: (s, org) => ({ jobId: org === "x" ? s.scanJobX : s.scanJobY }),
			reveals: (out) => field(out, "status") === "PENDING",
		},
		"projects.scanProposal": {
			kind: "by-id",
			input: (s, org) => ({ jobId: org === "x" ? s.scanJobX : s.scanJobY }),
			reveals: (out) => field(out, "status") === "PENDING",
		},
		// Addressed by a NAME: each org's project carries a distinct one, so "taken" reveals that the
		// addressed org holds a project of that name — and only the addressed org's name may read taken.
		"projects.nameAvailability": {
			kind: "by-id",
			input: (s, org) => ({ name: projectNameOf(s, org) }),
			reveals: (out) => field(out, "available") === false,
		},
		// The repositories of the org's GitHub app installations, or of the caller's own GitLab or
		// Bitbucket link. The fixture seeds no installation, so both addresses answer the app's state
		// with no repositories: the claim is only that the read answers at both, with no rows to mix.
		"projects.repositories": {
			kind: "gated",
			reason: "the org's GitHub app installations, of which the fixture seeds none, so neither address lists a repository",
			input: { provider: "github" },
			enterprise: { x: "ok", y: "ok" },
		},
		"projects.duplicateTargets": {
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org) }),
			reveals: (out, s, org) => field(out, "projectName") === projectNameOf(s, org),
		},
	},
};
