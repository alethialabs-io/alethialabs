// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create-project screen as a one-step page wizard (`lib/wizard/`).
//
// ONE STEP ON PURPOSE. Everything the screen asks fits on one screen, and most of it is filled in
// before the person arrives (see `deduce.ts`). The engine is still worth it for one step: one form,
// one schema, a draft that survives a reload or a git-link round trip, server refusals placed on
// their field, and nothing submitted silently.
//
// WHAT THE DRAFT KEEPS: the starting point, the name, the cloud account with its cloud and region,
// a description with the proposal Fill in made from it, and the repositories the person added —
// each with its branch and the scan it started (GIT-A2), so a reload re-reads each row's own scan and nothing is scanned twice. The account is kept by id: a
// reload, or the round trip through a git-app install, never swaps the account the person picked for
// another; an account that is gone or can no longer be chosen is re-picked. Never anything secret —
// the screen holds no secret, and an account id is not one. A link may still hand
// the screen a scan in the URL (`?scan=`, the step's external return param): it becomes a row.

import { z } from "zod";
import { CLOUD_PROVIDER_SLUGS } from "@/lib/cloud-providers/provider-slug";
import { DESCRIBE_EMPTY, DESCRIBE_MAX_CHARS } from "@/lib/scanner/describe-contract";
import { projectSchema } from "@/lib/validations/project-form.schema";
import { defineWizard } from "@/lib/wizard/define";

/** Every starting point, in the order the screen lists them. */
export const CREATE_SOURCES = [
	"import",
	"describe",
	"standard",
	"ai",
	"blank",
	"custom",
	"byo-helm",
	"byo-iac",
] as const;

/** One starting point. */
export type CreateSource = (typeof CREATE_SOURCES)[number];

/** The starting points that are a template, by template id. */
export const TEMPLATE_SOURCES = ["standard", "ai", "custom"] as const;

/** Narrows a string to a starting point. */
export function isCreateSource(value: string): value is CreateSource {
	return CREATE_SOURCES.some((source) => source === value);
}

/** Whether a starting point creates a cluster on a cloud, so the cloud and region are asked. */
export function sourceNeedsCloud(source: CreateSource): boolean {
	return (
		source === "import" ||
		source === "describe" ||
		source === "standard" ||
		source === "ai" ||
		source === "custom"
	);
}

/** The query param a scan travels in; it is the step's external return param. */
export const SCAN_PARAM = "scan";

/** What an import without a repository says. */
export const IMPORT_NEEDS_REPOSITORY = "Add a repository, or pick another starting point.";

/** What a Describe start that has not been filled in says. */
export const DESCRIBE_NEEDS_FILL = "Fill in from your description, or pick another way to start.";

/**
 * One repository the person added to an import: its URL (`""` when only its scan is known, from a
 * `?scan=` link), its branch (`""` for the default branch), and the scan adding it started.
 */
export const importedRepoSchema = z.object({
	repoUrl: z.string(),
	ref: z.string(),
	scanJobId: z.string(),
});

/** See {@link importedRepoSchema}. */
export type ImportedRepo = z.infer<typeof importedRepoSchema>;

/** The submit contract. The name rule is the project schema's own. */
export const createProjectSchema = z
	.object({
		source: z.enum(CREATE_SOURCES),
		name: projectSchema.shape.project_name,
		provider: z.enum(CLOUD_PROVIDER_SLUGS),
		identityId: z.string(),
		region: z.string(),
		repos: z.array(importedRepoSchema),
		// Minted once per draft and kept in it, so a retry or a second press sends the same attempt and
		// the server answers with the project the first one made (sent as `idempotencyKey`, CreateProjectOptions).
		attemptId: z.string(),
		// Describe it: the text the person wrote, and the proposal Fill in made from it ("" until then).
		description: z.string().max(DESCRIBE_MAX_CHARS),
		proposalId: z.string(),
	})
	.superRefine((values, ctx) => {
		if (sourceNeedsCloud(values.source) && values.region === "") {
			ctx.addIssue({ code: "custom", path: ["region"], message: "Pick a region." });
		}
		// An import needs a repository; it does NOT need a cloud account: without one the proposal is
		// attached unpriced, and the board asks for an account where it is needed.
		if (values.source === "import" && values.repos.length === 0) {
			ctx.addIssue({ code: "custom", path: ["repos"], message: IMPORT_NEEDS_REPOSITORY });
		}
		// A description is complete once it has been filled in: the proposal is what Create attaches.
		if (values.source === "describe" && values.description.trim() === "") {
			ctx.addIssue({ code: "custom", path: ["description"], message: DESCRIBE_EMPTY });
		} else if (values.source === "describe" && values.proposalId === "") {
			ctx.addIssue({ code: "custom", path: ["description"], message: DESCRIBE_NEEDS_FILL });
		}
	});

/** The form's values. */
export type CreateProjectValues = z.input<typeof createProjectSchema>;

/** The values once the submit contract has parsed them. */
export type CreateProjectOutput = z.output<typeof createProjectSchema>;

/** The wizard's id: the URL and draft namespace. */
export const CREATE_PROJECT_WIZARD_ID = "create-project";

export const createProjectWizard = defineWizard<CreateProjectValues, CreateProjectOutput>({
	id: CREATE_PROJECT_WIZARD_ID,
	presentation: "page",
	schema: createProjectSchema,
	steps: [
		{
			id: "project",
			label: "Project",
			fields: ["source", "name", "provider", "identityId", "region", "repos", "attemptId", "description", "proposalId"],
			schema: createProjectSchema,
			gate: { kind: "external", returnParams: [SCAN_PARAM] },
		},
	],
	draft: {
		// 2: one repository (`repoUrl`, `ref`) became a list of them, each with its scan (GIT-A2).
		version: 2,
		ttlMinutes: 24 * 60,
		schema: z.object({
			source: z.enum(CREATE_SOURCES).optional(),
			name: z.string().optional(),
			provider: z.enum(CLOUD_PROVIDER_SLUGS).optional(),
			// Optional, so a version-2 draft written before the account was kept still restores.
			identityId: z.string().optional(),
			region: z.string().optional(),
			repos: z.array(importedRepoSchema).optional(),
			// Kept, so a reload after a lost answer retries the SAME attempt rather than a new one.
			attemptId: z.string().optional(),
			// Optional, so a draft written before Describe it existed still restores. The text is kept so
			// nothing typed is lost; the proposal id, so a reload does not pay for Fill in again.
			description: z.string().max(DESCRIBE_MAX_CHARS).optional(),
			proposalId: z.string().optional(),
		}),
	},
});
