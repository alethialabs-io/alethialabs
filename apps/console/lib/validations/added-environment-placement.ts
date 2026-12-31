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
 *
 * `namespace` is the default, as it is for `alethia project env add`: the expensive placement (a
 * whole new cluster) should be the one the person chose, not the one they got for saying nothing.
 */
export const addedEnvironmentPlacementSchema = z.enum(["namespace", "dedicated"]).default("namespace");

/** An added environment's placement, after the default is applied. */
export type AddedEnvironmentPlacement = z.output<typeof addedEnvironmentPlacementSchema>;
