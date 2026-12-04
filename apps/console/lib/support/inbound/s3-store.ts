// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read-only bucket access of the inbound support-email path (MAIL-L4 #7251), implementing
// `SupportInboundObjectStore` as the IAM user `alethia-support-inbound-reader` — its own key from the
// env contract (env.ts), never the SES sending key and never the AWS default chain. Its policy grants
// `s3:GetObject` on `support/*`, `s3:ListBucket` under `support/` and `kms:Decrypt` via S3 only; this
// file asks for nothing more.
//
// Keys are always built by the caller from the configuration (`inboundObjectKey`) — this module
// never takes a key from a notification. The object's size is returned BEFORE its body is read, so
// an oversized object is refused without being downloaded.

import {
	GetObjectCommand,
	ListObjectsV2Command,
	NoSuchKey,
	S3Client,
} from "@aws-sdk/client-s3";
import type { SupportInboundConfig } from "./env";
import type {
	InboundObject,
	InboundObjectListing,
	SupportInboundObjectStore,
} from "./types";

/** Whether an S3 error says the object is not there (expired, or never written). */
function isMissing(err: unknown): boolean {
	if (err instanceof NoSuchKey) return true;
	return (
		typeof err === "object" &&
		err !== null &&
		"name" in err &&
		(err.name === "NoSuchKey" || err.name === "NotFound")
	);
}

/** Adapts the SDK's Node stream body to the port's `AsyncIterable<Uint8Array>`. */
async function* chunksOf(body: AsyncIterable<unknown>): AsyncIterable<Uint8Array> {
	for await (const chunk of body) {
		if (chunk instanceof Uint8Array) yield chunk;
		else if (typeof chunk === "string") yield new TextEncoder().encode(chunk);
	}
}

/** Whether a value can be iterated with `for await`. */
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		Symbol.asyncIterator in value
	);
}

/** The reader-key S3 store for a fully configured inbound path. */
export function createSupportInboundObjectStore(
	config: SupportInboundConfig,
	client: S3Client = new S3Client({
		region: config.region,
		credentials: config.credentials,
	}),
): SupportInboundObjectStore {
	return {
		async getObject(key: string): Promise<InboundObject | null> {
			try {
				const out = await client.send(
					new GetObjectCommand({ Bucket: config.bucket, Key: key }),
				);
				if (!out.Body || !isAsyncIterable(out.Body)) {
					throw new Error("support-inbound: S3 object has no readable body");
				}
				// A missing ContentLength reads as unknown-and-too-large rather than as zero.
				return {
					contentLength: out.ContentLength ?? Number.POSITIVE_INFINITY,
					body: chunksOf(out.Body),
				};
			} catch (err) {
				if (isMissing(err)) return null;
				throw err;
			}
		},

		async *listObjects(prefix: string): AsyncIterable<InboundObjectListing> {
			let token: string | undefined;
			do {
				const page = await client.send(
					new ListObjectsV2Command({
						Bucket: config.bucket,
						Prefix: prefix,
						ContinuationToken: token,
					}),
				);
				for (const obj of page.Contents ?? []) {
					if (obj.Key && obj.LastModified) {
						yield { key: obj.Key, lastModified: obj.LastModified };
					}
				}
				token = page.IsTruncated ? page.NextContinuationToken : undefined;
			} while (token);
		},
	};
}

/** Thrown when an object's stream turns out longer than the cap it was admitted under. */
export class InboundObjectTooLargeError extends Error {
	constructor(limit: number) {
		super(`support-inbound: object exceeds ${limit} bytes`);
		this.name = "InboundObjectTooLargeError";
	}
}

/**
 * Reads an admitted object into memory, refusing (mid-stream) if it grows past `limit` — the
 * ContentLength check happens before this is called; this is the belt to that check's braces.
 */
export async function readObjectBytes(
	object: InboundObject,
	limit: number,
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of object.body) {
		total += chunk.byteLength;
		if (total > limit) throw new InboundObjectTooLargeError(limit);
		chunks.push(chunk);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}
