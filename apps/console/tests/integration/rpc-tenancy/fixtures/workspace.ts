// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `workspace.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, hasElement, numberField, PROJECT_SLUG, stringField } from "../kit";

/** The `workspace.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "workspace",
	fixtures: {
		// The app shell's reads (#6114).
		"workspace.context": {
			// The org list is the CALLER's (the same at X and Y); `activeOrgId` and the entitlements are
			// the addressed org's — so the marker is which org the context says the request is on.
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({
				x: stringField(out, "activeOrgId") === s.orgX,
				y: stringField(out, "activeOrgId") === s.orgY,
			}),
		},
		"workspace.projects": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasElement(out, "id", s.projectX), y: hasElement(out, "id", s.projectY) }),
		},
		"workspace.jobs": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasElement(out, "id", s.jobX), y: hasElement(out, "id", s.jobY) }),
		},
		"workspace.recentJobs": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasElement(out, "id", s.jobX), y: hasElement(out, "id", s.jobY) }),
		},
		"workspace.supportCases": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasElement(out, "id", s.caseX), y: hasElement(out, "id", s.caseY) }),
		},
		"workspace.setupGuide": {
			// Its counts are the addressed org's: X has three members (U, V, W), Y has two (U, W).
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: numberField(out, "memberCount") === 3, y: numberField(out, "memberCount") === 2 }),
		},
		"workspace.environments": {
			// The same slug names a project in each org; the answer must be the ADDRESSED org's project's.
			kind: "org-scoped",
			input: { project: PROJECT_SLUG },
			markers: (out, s) => ({
				x: hasElement(out, "project_id", s.projectX),
				y: hasElement(out, "project_id", s.projectY),
			}),
		},
	},
};
