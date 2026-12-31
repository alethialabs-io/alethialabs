// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where an environment ADDED to an existing project runs, as the console offers it. Its own module,
// imported by the new-environment dialog and by the two server actions behind it, because the dialog
// is mounted by the environment switcher on most console pages: `project-form.schema.ts` drags the
// Drizzle insert schemas into the client bundle with it, and every one of those pages paid for it.

import { z } from "zod";

/**
 * In its own namespace on the cluster the project already has (`namespace`), or on a cluster of its
 * own (`dedicated`). `vcluster` is a stored placement but is not offered here: no console surface
 * explains what it costs or does.
 */
export const addedEnvironmentPlacementSchema = z.enum(["namespace", "dedicated"]);

/** An added environment's placement. */
export type AddedEnvironmentPlacement = z.output<typeof addedEnvironmentPlacementSchema>;

/**
 * The placement an added environment gets when the person says nothing: the one that WORKS for this
 * project. A namespace on the existing cluster when there is one — the cheap rung, as for
 * `alethia project env add` — and otherwise a cluster of its own, because a namespace placement with
 * no cluster to land on is refused.
 */
export function defaultAddedPlacement(
	host: ReturnType<typeof placementHost>,
): AddedEnvironmentPlacement {
	return host ? "namespace" : "dedicated";
}

/** What {@link placementHost} reads of each environment: the rows the switcher already lists. */
export interface PlacementHostCandidate {
	name: string;
	is_default: boolean;
	fabric_id: string | null;
	placement_mode: string;
}

/**
 * The cluster a NAMESPACE placement added to this project lands on, or null when the project has
 * none — ONE rule, read by the dialog (to decide what it offers and says) and by the server action
 * (to decide where the row goes), so the two cannot disagree.
 *
 * The host is the Fabric of the first environment that has one, the default environment first. A
 * project made through Create project always has one (`insertProjectWithDefaultFabric` places every
 * environment on a Fabric); a project whose environments were all added as `dedicated` before this
 * choice existed has none — the provisioner creates their clusters at deploy — and so offers no
 * namespace placement until it does. `owner` names the environment that runs the cluster (the
 * `dedicated` one on that Fabric), or null when no environment owns it.
 */
export function placementHost(
	envs: readonly PlacementHostCandidate[],
): { fabricId: string; owner: string | null } | null {
	const ordered = [...envs].sort((a, b) => Number(b.is_default) - Number(a.is_default));
	const host = ordered.find((e) => e.fabric_id !== null);
	if (!host?.fabric_id) return null;
	const fabricId = host.fabric_id;
	const owner = ordered.find((e) => e.fabric_id === fabricId && e.placement_mode === "dedicated");
	return { fabricId, owner: owner?.name ?? null };
}
