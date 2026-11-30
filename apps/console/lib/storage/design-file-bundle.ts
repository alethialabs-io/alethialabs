// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The object store for a design file job's frozen inputs when they are too large to sit inline in
// the job's config_snapshot (#6877, maintainer ruling: option (c)).
//
// The snapshot then holds `{ ref, sha256, size }` and nothing else of the inputs. The key is the
// content's own sha256, so writing the same inputs twice is one object, and a ref can never name
// bytes other than the ones its hash was taken over. The claim route hands the bytes to the runner
// that claimed the job (lib/runners/claim-grants.ts, `designFileBundle`), and the runner checks the
// sha256 — which arrives inside the SIGNED snapshot — before it reads a byte of them.

import { createHash } from "node:crypto";
import { z } from "zod";
import { type StorageBackend, storage } from "@/lib/storage";

/** Object-storage bucket holding design file job bundles. */
export const DESIGN_FILE_BUNDLE_BUCKET = "design-file-bundles";

/** Inputs up to this many serialized bytes ride inline in the snapshot; larger ones are bundled. */
export const DESIGN_FILE_INLINE_MAX_BYTES = 256 * 1024;

/**
 * The largest bundle the console writes (16 MiB). The bundle reaches the runner inside the claim
 * response, so it is bounded by what one JSON response should carry; a project whose design reads
 * past this is refused at enqueue with its size, not truncated.
 */
export const DESIGN_FILE_BUNDLE_MAX_BYTES = 16 * 1024 * 1024;

/** Where a bundle is, what its bytes hash to, and how many there are. */
export interface DesignFileBundleRef {
	readonly ref: string;
	readonly sha256: string;
	readonly size: number;
}

/** The lowercase hex sha256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The storage key of the bundle whose content hashes to `sha256`. */
function designFileBundleKey(sha256: string): string {
	return `bundles/${sha256}.json`;
}

/** A bundle refused for its size, named with the size and the limit. */
export class DesignFileBundleTooLargeError extends Error {
	/** Builds the refusal for a bundle of `size` bytes. */
	constructor(readonly size: number) {
		super(
			`the design file job's inputs are ${size} bytes, over the ${DESIGN_FILE_BUNDLE_MAX_BYTES}-byte limit for one job`,
		);
		this.name = "DesignFileBundleTooLargeError";
	}
}

/** Writes `bytes` as a bundle and returns its reference. Refuses a bundle over the limit. */
export async function putDesignFileBundle(
	bytes: Uint8Array,
	store: StorageBackend = storage,
): Promise<DesignFileBundleRef> {
	if (bytes.byteLength > DESIGN_FILE_BUNDLE_MAX_BYTES) {
		throw new DesignFileBundleTooLargeError(bytes.byteLength);
	}
	const sha256 = sha256Hex(bytes);
	const ref = designFileBundleKey(sha256);
	await store.put(DESIGN_FILE_BUNDLE_BUCKET, ref, bytes, "application/json");
	return { ref, sha256, size: bytes.byteLength };
}

/** Reads a bundle's bytes, or null when the store has no object at `ref`. */
async function getDesignFileBundle(
	ref: string,
	store: StorageBackend = storage,
): Promise<Uint8Array | null> {
	return store.get(DESIGN_FILE_BUNDLE_BUCKET, ref);
}

/** The part of a DESIGN_FILE snapshot the claim reads: the bundle reference, when there is one. */
const snapshotBundleSchema = z.object({
	design_file: z.object({
		bundle: z.object({ ref: z.string().min(1), sha256: z.string().min(1) }),
	}),
});

/**
 * The bundle a DESIGN_FILE job's snapshot references, base64-encoded for the claim response; null
 * when the snapshot carries its payload inline. Throws when the snapshot names a bundle the store
 * does not hold, so the claim fails the job with that reason rather than handing the runner a job
 * it cannot start.
 *
 * The console does not check the hash here: the runner does, against the sha256 in the signed
 * snapshot, which is the check that covers every hop between the store and the job.
 */
export async function designFileBundleForClaim(
	snapshot: unknown,
	store: StorageBackend = storage,
): Promise<string | null> {
	const parsed = snapshotBundleSchema.safeParse(snapshot);
	if (!parsed.success) return null;
	const { ref } = parsed.data.design_file.bundle;
	const bytes = await getDesignFileBundle(ref, store);
	if (!bytes) throw new Error(`the design file bundle ${ref} is not in the object store`);
	return Buffer.from(bytes).toString("base64");
}
