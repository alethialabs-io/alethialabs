// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The environments a new project can be created with (#844), as data: the placement selector draws
// them, and the create builders (the Create project page and MCP's create_project) read the default
// matrix. A plain module, so a server module can read it without importing the selector's client code.

import type { EnvironmentLifecycle, EnvironmentStage, PlacementMode } from "@/lib/db/schema";
import type { EnvironmentSpec } from "@/lib/queries/projects";

/** A row in the onboarding environment catalog — the default fan-out the selector starts from. */
export interface EnvironmentTemplate {
	/** Also the key of its label and one-line intent, `design.placement.environment.<name>`. */
	name: "production" | "staging" | "dev" | "preview";
	stage: EnvironmentStage;
	placement_mode: PlacementMode;
	namespace?: string;
	lifecycle?: EnvironmentLifecycle;
	/** Production is the default env — always on, can't be toggled off. */
	required?: boolean;
}

/** The four environments the front door seeds by default (the #844 matrix). Order is display order. */
export const ENVIRONMENT_CATALOG: EnvironmentTemplate[] = [
	{
		name: "production",
		stage: "production",
		placement_mode: "dedicated",
		required: true,
	},
	{
		name: "staging",
		stage: "staging",
		placement_mode: "dedicated",
	},
	{
		name: "dev",
		stage: "development",
		placement_mode: "namespace",
		namespace: "dev",
	},
	{
		name: "preview",
		stage: "development",
		placement_mode: "namespace",
		namespace: "preview",
		lifecycle: "ephemeral",
	},
];

/** The default environment matrix — the initial value the host form seeds the selector with. */
export const DEFAULT_ENVIRONMENT_MATRIX: EnvironmentSpec[] =
	ENVIRONMENT_CATALOG.map((t) => ({
		name: t.name,
		stage: t.stage,
		placement_mode: t.placement_mode,
		lifecycle: t.lifecycle,
		namespace: t.placement_mode === "dedicated" ? null : (t.namespace ?? t.name),
		is_default: t.required ?? false,
	}));
