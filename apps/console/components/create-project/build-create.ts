// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the create screen sends, and where it goes after: the `CreateProjectInput` for the chosen
// starting point, and the canvas seed (`lib/projects/canvas-handoff.ts`) the canvas starts from.
//
// Pure: the screen hands in the parsed form values and gets both back. An import also says which
// scans' proposal to attach once the project exists (GIT-A2); the seed then names that proposal.

import type { CreateProjectInput } from "@/app/server/actions/projects";
import { DEFAULT_ENVIRONMENT_MATRIX } from "@/components/design-project/placement-selector";
import type { FieldErrors } from "@/lib/actions/result";
import type { CanvasSeed } from "@/lib/projects/canvas-handoff";
import type { EnvironmentSpec } from "@/lib/queries/projects";
import { projectSchema } from "@/lib/validations/project-form.schema";

import type { CreateProjectOutput } from "./create-project.wizard";
import { buildCreateInput, buildEmptyCreateInput } from "./templates";

/**
 * A new project's environments: production alone, on its own cluster. More are added from the
 * project; the first screen asks nothing about environments or placement.
 */
export const PRODUCTION_ONLY: EnvironmentSpec[] = DEFAULT_ENVIRONMENT_MATRIX.filter((env) => env.is_default);

/**
 * The proposal to attach to the project once it exists, and where the person chose to place it (no
 * account: unpriced): an import's is named by the scans it is made from, in whatever state they are
 * in; a description's by the proposal Fill in stored.
 */
export type ProposalAttach =
	| {
			readonly kind: "scans";
			readonly scanJobIds: readonly string[];
			readonly identityId: string | null;
			readonly region: string;
	  }
	| {
			readonly kind: "proposal";
			readonly proposalId: string;
			readonly identityId: string | null;
			readonly region: string;
	  };

/**
 * What the create sends, and the seed the canvas opens with. For an import `seed` is what the canvas
 * opens with if the attach fails; a proposal seed replaces it once the proposal is attached.
 */
export interface CreatePlan {
	readonly input: CreateProjectInput;
	readonly seed: CanvasSeed;
	readonly attach: ProposalAttach | null;
}

/** The project's first environment, in the region the person chose. */
function firstEnvironment(region: string) {
	return { name: "production", stage: "production" as const, region };
}

/** An empty project: no cluster preset and no cloud account, both chosen on the canvas. */
function emptyInput(values: CreateProjectOutput): CreateProjectInput {
	return buildEmptyCreateInput({
		projectName: values.name,
		defaultEnvironment: firstEnvironment(values.region),
		environments: PRODUCTION_ONLY,
	});
}

/**
 * The create for `values`.
 *
 *   - import: an EMPTY project in the chosen region, on the chosen account when there is one, with
 *     the scans' proposal to attach (GIT-A2). Nothing a scan found is inlined into the project: the
 *     proposal is drawn on the board as changes to accept, so a scan still running can never yield
 *     an empty project that looks finished.
 *   - a description: the same, with the proposal Fill in stored to attach by its id.
 *   - a template: the cluster preset on the chosen cloud when an account was chosen, an empty project
 *     when not; the template seed sizes the cluster on the canvas either way, and a missing account
 *     is the canvas review's to report.
 *   - blank: an empty project; the canvas starts blank.
 *   - your chart or module: an empty project; the canvas opens the attach flow.
 */
export function buildCreate(values: CreateProjectOutput): CreatePlan {
	switch (values.source) {
		case "import": {
			const empty = emptyInput(values);
			const identityId = values.identityId || null;
			return {
				input: { ...empty, project: { ...empty.project, cloud_identity_id: identityId } },
				seed: { kind: "blank" },
				attach: { kind: "scans", scanJobIds: values.repos.map((r) => r.scanJobId), identityId, region: values.region },
			};
		}
		case "describe": {
			const empty = emptyInput(values);
			const identityId = values.identityId || null;
			return {
				input: { ...empty, project: { ...empty.project, cloud_identity_id: identityId } },
				seed: { kind: "blank" },
				attach: { kind: "proposal", proposalId: values.proposalId, identityId, region: values.region },
			};
		}
		case "standard":
		case "ai":
		case "custom": {
			const seed: CanvasSeed = { kind: "template", templateId: values.source, provider: values.provider };
			if (!values.identityId) return { input: emptyInput(values), seed, attach: null };
			return {
				input: buildCreateInput({
					projectName: values.name,
					template: values.source,
					provider: values.provider,
					cloudIdentityId: values.identityId,
					defaultEnvironment: firstEnvironment(values.region),
					environments: PRODUCTION_ONLY,
				}),
				seed,
				attach: null,
			};
		}
		case "blank":
			return { input: emptyInput(values), seed: { kind: "blank" }, attach: null };
		case "byo-helm":
			return { input: emptyInput(values), seed: { kind: "byo", attach: "chart" }, attach: null };
		case "byo-iac":
			return { input: emptyInput(values), seed: { kind: "byo", attach: "iac" }, attach: null };
	}
}

/** The form key a refusal no field owns is filed under; the wizard shows it above the button. */
export const FORM_REFUSAL_KEY = "form";

/**
 * Which field a create refusal is about. The server returns the refusal as a sentence with no field,
 * so this asks the two questions the screen can answer for itself rather than reading the sentence:
 * does the name break the project schema's rule, and does the org already hold it (asked of the
 * server again, `isNameTaken`)? Either one puts it on the name. Otherwise it is about the cloud
 * account when one was sent — the only other thing on the screen the server checks — and about the
 * name when none was. A check that fails to answer is not read as "the name is free".
 */
export async function refusalFields(args: {
	readonly message: string;
	readonly name: string;
	readonly identitySent: boolean;
	readonly isNameTaken: () => Promise<boolean | null>;
}): Promise<FieldErrors> {
	const { message, name, identitySent, isNameTaken } = args;
	if (!projectSchema.shape.project_name.safeParse(name.trim()).success) return { name: [message] };
	const taken = await isNameTaken();
	if (taken === true || !identitySent) return { name: [message] };
	if (taken === false) return { identityId: [message] };
	return { [FORM_REFUSAL_KEY]: [message] };
}
