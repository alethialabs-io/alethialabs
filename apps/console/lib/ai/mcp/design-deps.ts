// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The default dependencies of the MCP design tools (lib/ai/mcp/design.ts): the server actions the
// canvas and the CLI design route write through, the revision and key reads of
// lib/ai/mcp/design-store.ts, and the change-PR request the CLI's `changes open-pr` route makes.

import "server-only";
import { getProjectAsFormData, updateProjectDesign } from "@/app/server/actions/projects";
import { tryCreateProjectForCaller } from "@/lib/projects/create-for-caller";
import { CredentialKnobRefusedError } from "@/lib/cloud-providers/credential-knobs";
import { CloudIdentityRefusedError } from "@/lib/cloud-providers/design-identities";
import { z } from "zod";
import { authorize } from "@/lib/authz/guard";
import { changeRefusalText } from "@/lib/git/change-pr/refusal-message";
import { requestChangePullRequest } from "@/lib/git/change-pr/request";
import { resolveCliWriteEnvironment } from "@/lib/cli/resolve-project";
import { guardComponentWrite } from "@/lib/management-mode/gate";
import { GitManagedWriteRefusedError } from "@/lib/management-mode/refusal";
import type { DesignDeps } from "./design";
import { RegionMoveRefusedError } from "@/lib/projects/region-move";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { addProjectEnvironment, findEnvironmentByName } from "@/lib/environments/add-environment";
import {
	designKeyHash,
	designRequestHash,
	findKeyedDesignWrite,
	findKeyedProjectCreate,
	findProjectByName,
	readCreatedProject,
	readEnvironmentDesignRevision,
} from "./design-store";
import { getVerifiedCloudIdentities } from "@/app/server/actions/aws/identities";
import { isCloudOffered } from "@/lib/cloud-providers/availability";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { attachScanProposal, proposeFromScans } from "@/lib/proposals/server";
import { McpToolRefusal } from "./served";

/** The default design dependencies. */
export const defaultDesignDeps: DesignDeps = {
	readDesign: async (projectId, environmentId) => (await getProjectAsFormData(projectId, environmentId)).formData,
	designRevision: readEnvironmentDesignRevision,
	findKeyedWrite: findKeyedDesignWrite,
	findProjectByName,
	findKeyedCreate: findKeyedProjectCreate,
	requestHash: designRequestHash,
	keyHash: designKeyHash,
	writeDesign: async ({ projectId, environmentId, design, keyHash }) => {
		// Reached only after `readDesign` authorized the caller for the project.
		const target = await resolveCliWriteEnvironment(projectId, environmentId);
		if (!target.ok) return { ok: false, error: "That environment was not found in this project." };
		try {
			// A git-managed project's components are written by its sync alone (decision M18). Asked as
			// an editor, as the write below is, so the refusal's repository name reaches only an editor.
			const actor = await authorize("edit", { type: "project", id: projectId });
			await guardComponentWrite(actor, projectId, "edit");
			await updateProjectDesign(projectId, target.id, design, { idempotencyKey: keyHash });
			return { ok: true, value: null };
		} catch (err) {
			// The refusals a caller can act on name the component and key, where in the design, or the
			// file that owns it, and never a secret value. Anything else is a fault, not advice.
			if (
				err instanceof CredentialKnobRefusedError ||
				err instanceof CloudIdentityRefusedError ||
				err instanceof GitManagedWriteRefusedError ||
				err instanceof RegionMoveRefusedError
			) {
				return { ok: false, error: err.message };
			}
			throw err;
		}
	},
	openChangePullRequest: async (_actor, projectId, origin) => {
		// The writer reads the project by id; anything else is a project this caller cannot name.
		if (!z.string().uuid().safeParse(projectId).success) {
			const text = changeRefusalText("not_found");
			return { ok: false, reason: "not_found", kinds: [], message: text.message, hint: text.hint };
		}
		// The board's verb: `edit` on the project, held to the token's ceiling (scopes and projects).
		const actor = await authorize("edit", { type: "project", id: projectId });
		return requestChangePullRequest(actor, projectId, origin);
	},
	createProject: async ({ design, keyHash, requestHash }) => {
		// The key and request digests were derived on the server from the agent's key and arguments
		// (lib/ai/mcp/design.ts), so they go to the create directly, not through a server action.
		const created = await tryCreateProjectForCaller(design, () => ({ keySha256: keyHash, requestSha256: requestHash }));
		if (created.ok) return { ok: true, value: { projectId: created.project.id } };
		// A concurrent create bound this key to another request first.
		if (created.code === "key_reused") return { ok: false, error: created.error, keyReused: true };
		// A region the catalog does not list for the account's cloud (lib/projects/region-problem.ts).
		if (created.field === "region") return { ok: false, error: created.error, field: "region" };
		// A refusal about the caller (no permission, a read-only organisation, a connection without
		// the create scope) is the connection's, answered as `forbidden` like every other tool's
		// permission refusal, not as a design problem. Its sentence says which fix applies.
		if (created.code) throw new McpToolRefusal("forbidden", created.error);
		return { ok: false, error: created.error };
	},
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
	attachScans: async ({ projectId, jobIds, identityId, region }) => {
		const attached = await attachScanProposal({ project_id: projectId, scan_job_ids: [...jobIds], identity_id: identityId, region });
		if (!attached.ok) throw new Error(`attach refused: ${attached.reason}`);
	},
	createdProject: (actor, projectId, jobIds) => readCreatedProject(actor, projectId, jobIds),
	createEnvironment: async (actor, projectId, input) => {
		// The CLI route's resolver and verb: the project in the caller's organization, by id or name,
		// with `edit` held to the token's ceiling. A refusal reads as an absence.
		const project = await resolveCliProjectAuthorized(actor, projectId, "edit");
		if (!project) return { status: "not_found" };
		// A repeated call finds what the first one created, and creates nothing.
		const existing = await findEnvironmentByName(project.id, input.name);
		if (existing) return { status: "exists", environment: existing };
		const outcome = await addProjectEnvironment(actor, project.id, input);
		if (!outcome.ok && outcome.reason === "name_taken") {
			// Lost a race with a concurrent add of the same name: answer what won.
			const winner = await findEnvironmentByName(project.id, input.name);
			if (winner) return { status: "exists", environment: winner };
		}
		return outcome;
	},
};
