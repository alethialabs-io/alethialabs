// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The reads and the one write a shorthand create makes (lib/projects/create-shorthand.ts), as the
// caller `currentActor()` names: MCP binds it to the token's actor, the CLI route to the CLI caller's
// (`runWithActor`). One implementation, so `create_project` and `alethia project create` read the same
// accounts and scans the Create project page does.

import "server-only";
import { getVerifiedCloudIdentities } from "@/app/server/actions/aws/identities";
import { isCloudOffered } from "@/lib/cloud-providers/availability";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { attachScanProposal, proposeFromScans } from "@/lib/proposals/server";
import type { ShorthandDeps } from "./create-shorthand";

/** {@link ShorthandDeps} for the bound caller. */
export const shorthandDeps: ShorthandDeps = {
	cloudAccountProvider: async (identityId) => {
		// The accounts the caller may use, as the create page lists them: verified, on an offered cloud.
		const identity = (await getVerifiedCloudIdentities()).find((i) => i.id === identityId);
		if (!identity || !isCloudOffered(identity.provider) || !isCloudProviderSlug(identity.provider)) return null;
		return identity.provider;
	},
	scansProposal: async (jobIds) => {
		const view = await proposeFromScans(jobIds);
		if (view === null) return null;
		if (view.state === "ready") return { state: "ready", proposalId: view.proposal_id };
		return { state: view.state };
	},
};

/**
 * Attaches the proposal of scans `jobIds` to the project the shorthand just made, placed on the
 * account. Called once, by the request that made the project, never on a replay. Throws when it cannot.
 */
export async function attachShorthandScans(input: {
	projectId: string;
	jobIds: readonly string[];
	identityId: string | null;
	region: string;
}): Promise<void> {
	const attached = await attachScanProposal({
		project_id: input.projectId,
		scan_job_ids: [...input.jobIds],
		identity_id: input.identityId,
		region: input.region,
	});
	if (!attached.ok) throw new Error(`attach refused: ${attached.reason}`);
}
