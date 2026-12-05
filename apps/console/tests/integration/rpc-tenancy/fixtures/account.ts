// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `account.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature } from "../kit";

/** The `account.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "account",
	fixtures: {
		// ── #6131: the create flow and the duplicate dialog. ─────────────────────────────────────────
		// The account dialog's release-email switch: whether the CALLER's own address is opted in
		// to the `releases` topic of the SES contact list. A property of the person, so the same at every org address. The suite sets no
		// SES contact list, so the reader answers `{ available: false }` at both — the claim is only that the
		// address does not change it.
		"account.releaseEmails": {
			kind: "not-org-scoped",
			reason: "the caller's own release-email subscription, which belongs to the person, not to an org",
			input: undefined,
		},
		// EDN-E9-UI (#8656 Q9): the account dialog's notices — which organizations the CALLER is an
		// active member of require a second factor. Read from the caller's own memberships, so the same
		// at every org address; the seeded orgs set no policy, so it answers none at both.
		"account.secondFactorRequirements": {
			kind: "not-org-scoped",
			reason: "the organizations the caller belongs to that require a second factor, read from the caller's own memberships",
			input: undefined,
		},
	},
};
