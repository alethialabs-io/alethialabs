// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How many resources an environment's (or a deployed runner's) tofu state still tracks — the witness
// the delete-blocker decision reads (./blockers.ts). Counts MANAGED resource instances only: a `data`
// source is a read, not something running in the customer's cloud.
//
// Fails toward BLOCKING, the same asymmetry lib/reclaim/state.ts states for orphan reclaim: a state we
// cannot parse is `unreadable`, never zero, because reading it as empty would let a delete strand
// everything it tracks. An ABSENT object is zero — nothing was ever written, which is exactly a FAILED
// first plan.

import { asRecord } from "@/lib/records";
import { storage } from "@/lib/storage";
import { TOFU_STATE_BUCKET } from "@/lib/storage/tofu-state";
import type { StateResources } from "./blockers";

/** Counts the managed resource instances in a parsed tofu state document. */
export function countManagedInstances(state: unknown): number {
	const resources = asRecord(state).resources;
	if (!Array.isArray(resources)) return 0;
	let count = 0;
	for (const resource of resources) {
		const r = asRecord(resource);
		// `mode` is "managed" or "data"; a state written before modes existed has none and is managed.
		if (r.mode !== undefined && r.mode !== "managed") continue;
		count += Array.isArray(r.instances) ? r.instances.length : 0;
	}
	return count;
}

/** What the state object at `stateKey` holds, read from the console's state storage. */
export async function stateResources(stateKey: string): Promise<StateResources> {
	const raw = await storage.get(TOFU_STATE_BUCKET, stateKey);
	if (!raw) return { kind: "count", count: 0 };
	try {
		return { kind: "count", count: countManagedInstances(JSON.parse(new TextDecoder().decode(raw))) };
	} catch {
		return { kind: "unreadable" };
	}
}
