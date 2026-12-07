// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT A DELETE LEAVES IN STATE STORAGE (#6927, unit 6). A release keeps the environment's tofu state
// as a read-only copy, so the handover bundle stays downloadable after it (./release.ts). The design
// signed off on 2026-12-04 says how long: "until the environment or its project is deleted". Before
// this module nothing removed it — nor the empty state a destroyed environment leaves — so every
// deleted environment left an object nobody could address again.
//
// WHY IT IS SAFE TO REMOVE. A delete runs only when nothing blocks it (./list.ts): every state it
// removes is either empty of managed resources, or the state of a RELEASED environment, whose person
// had to download the bundle holding that state before the release ran. An unreadable state blocks
// the delete, so it never reaches here.
//
// ORDER. Removal runs AFTER the delete's transaction commits. A delete that rolls back must keep its
// state; a removal that fails after the commit leaves an object no one reads, which is logged and is
// not a reason to report the delete as failed.

import { eq } from "drizzle-orm";
import { log } from "@/lib/observability/log";
import { projectEnvironments, projectFabrics } from "@/lib/db/schema";
import { storage, type StorageBackend } from "@/lib/storage";
import { projectStateKey, TOFU_STATE_BUCKET } from "@/lib/storage/tofu-state";
import type { BlockerDb } from "./list";

/** An environment as its own state key needs it. */
export interface EnvironmentStateOwner {
	id: string;
	project_id: string;
	placement_mode: string;
}

/**
 * The state object an environment's delete leaves behind, or null for a namespace or vcluster
 * tenant: a tenant's state is its Fabric's, shared with the other tenants, so deleting one tenant
 * must not touch it (lib/storage/tofu-state.ts → `stateKeyForJob`).
 */
export function environmentStateKey(env: EnvironmentStateOwner): string | null {
	return env.placement_mode === "dedicated" ? projectStateKey(env.project_id, env.id) : null;
}

/**
 * Every state object a delete of project `projectId` leaves with nobody to read it: each dedicated
 * environment's own, and each of the project's Fabrics'. Read BEFORE the delete, inside its
 * transaction, because the rows that name them cascade away with the project.
 */
export async function projectStateKeys(db: Pick<BlockerDb, "select">, projectId: string): Promise<string[]> {
	// One after the other: both run on the delete's own transaction, which is one connection.
	const envs = await db
		.select({
			id: projectEnvironments.id,
			project_id: projectEnvironments.project_id,
			placement_mode: projectEnvironments.placement_mode,
		})
		.from(projectEnvironments)
		.where(eq(projectEnvironments.project_id, projectId));
	const fabrics = await db.select({ id: projectFabrics.id }).from(projectFabrics).where(eq(projectFabrics.project_id, projectId));
	const keys = new Set<string>();
	for (const env of envs) {
		const key = environmentStateKey(env);
		if (key) keys.add(key);
	}
	for (const fabric of fabrics) keys.add(projectStateKey(projectId, fabric.id));
	return [...keys];
}

/**
 * Removes the state objects at `keys` after the delete that orphaned them committed. Never throws:
 * a failure is logged with its key and the rest are still removed.
 */
export async function removeStateCopies(keys: readonly string[], store: Pick<StorageBackend, "del"> = storage): Promise<void> {
	const results = await Promise.allSettled(keys.map((key) => store.del(TOFU_STATE_BUCKET, key)));
	results.forEach((result, i) => {
		if (result.status === "rejected") {
			log.warn("deletion: a deleted environment's state copy was not removed", {
				key: keys[i],
				error: String(result.reason),
			});
		}
	});
}
