// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Countersigned order forms (#8081): the PDF staff attach to a contract activation, stored in object
// storage under a key this module mints, and read back for the activation's admin contact.
//
// Staff upload first (the platform route answers the key), then name the key when they create the
// contract activation, which re-reads the object to record its size and SHA-256 — so the activation
// pins the exact bytes the contact is asked to acknowledge. Only keys of this module's own shape are
// accepted, so a create cannot point an activation at another bucket's object.

import { createHash, randomUUID } from "node:crypto";
import { storage } from "@/lib/storage";
import { ORDER_FORM_BUCKET, ORDER_FORM_MAX_BYTES } from "./constants";

/** The shape of a key this module minted. */
export const ORDER_FORM_KEY = /^order-forms\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.pdf$/;

/** A stored order form's facts. */
export interface StoredOrderForm {
	key: string;
	bytes: number;
	sha256: string;
	/** Whether the bytes start with the PDF header. */
	isPdf: boolean;
}

/** Why an upload was refused. */
export type OrderFormUploadRefusal = "empty" | "too_large" | "not_pdf";

/** Whether `bytes` start with `%PDF-`. */
export function looksLikePdf(bytes: Uint8Array): boolean {
	const header = [0x25, 0x50, 0x44, 0x46, 0x2d];
	return bytes.length >= header.length && header.every((b, i) => bytes[i] === b);
}

/** The facts of `bytes` stored at `key`. */
function factsOf(key: string, bytes: Uint8Array): StoredOrderForm {
	return { key, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), isPdf: looksLikePdf(bytes) };
}

/** Checks an upload before it is stored. Null when it may be stored. */
export function orderFormUploadRefusal(bytes: Uint8Array): OrderFormUploadRefusal | null {
	if (bytes.length === 0) return "empty";
	if (bytes.length > ORDER_FORM_MAX_BYTES) return "too_large";
	if (!looksLikePdf(bytes)) return "not_pdf";
	return null;
}

/** Stores an order form PDF under a fresh key. The caller has checked {@link orderFormUploadRefusal}. */
export async function storeOrderForm(bytes: Uint8Array): Promise<StoredOrderForm> {
	const key = `order-forms/${randomUUID()}.pdf`;
	await storage.put(ORDER_FORM_BUCKET, key, bytes, "application/pdf");
	return factsOf(key, bytes);
}

/** Reads a stored order form's facts; null when the key is not one of ours or nothing is stored there. */
export async function readOrderForm(key: string): Promise<StoredOrderForm | null> {
	if (!ORDER_FORM_KEY.test(key)) return null;
	const bytes = await storage.get(ORDER_FORM_BUCKET, key);
	return bytes ? factsOf(key, bytes) : null;
}

/** The bytes of a stored order form, for the activation's contact; null when it is gone. */
export async function orderFormBytes(key: string): Promise<Uint8Array | null> {
	if (!ORDER_FORM_KEY.test(key)) return null;
	return storage.get(ORDER_FORM_BUCKET, key);
}
