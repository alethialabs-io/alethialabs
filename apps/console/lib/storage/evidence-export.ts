// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a prepared Evidence export lives for its 24 hours (S10).
//
// The object key is `<org id>/<user id>/<expiry epoch seconds>-<uuid>.<zip|pdf|csv>`. The download
// route never takes a key from the request: it takes only the token — `<epoch>-<uuid>` for the proof
// bundle, `<epoch>-<uuid>.pdf` or `.csv` for the PDF summary or the CSV of every check — and rebuilds
// the key from the signed-in session's org and user, so a file can be fetched only by the person who
// prepared it, in the org it was prepared in — a token copied to someone else opens nothing. A bundle
// token carries no extension, so the links prepared before the PDF and CSV formats still resolve.

/** The bucket prepared bundles are kept in. */
export const EVIDENCE_EXPORT_BUCKET = "evidence-exports";

/** How long a prepared bundle can be downloaded. */
export const EVIDENCE_EXPORT_TTL_MS = 24 * 60 * 60 * 1000;

/** What an export can be prepared as: the proof bundle, the PDF summary, or the CSV of every check. */
export const EXPORT_FORMATS = ["bundle", "pdf", "csv"] as const;

/** One export format. */
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Each format's file extension and media type. */
export const EXPORT_FILE: Record<ExportFormat, { ext: "zip" | "pdf" | "csv"; type: string }> = {
	bundle: { ext: "zip", type: "application/zip" },
	pdf: { ext: "pdf", type: "application/pdf" },
	csv: { ext: "csv", type: "text/csv; charset=utf-8" },
};

/** The shape of a token: the expiry in epoch seconds, a dash, a v4 uuid, and `.pdf` or `.csv` when not a bundle. */
const TOKEN = /^(\d{10})-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\.(pdf|csv))?$/;

/** A parsed token: when it expires (ms), its base (`<epoch>-<uuid>`) and the format it was prepared as. */
export interface ExportToken {
	expiry: number;
	base: string;
	format: ExportFormat;
}

/** Parses `token`, or null when it is not one. */
export function parseExportToken(token: string): ExportToken | null {
	const m = TOKEN.exec(token);
	if (!m) return null;
	const format: ExportFormat = m[3] === "pdf" ? "pdf" : m[3] === "csv" ? "csv" : "bundle";
	return { expiry: Number(m[1]) * 1000, base: `${m[1]}-${m[2]}`, format };
}

/** A new token for a `format` export that expires at `expiresAt`. */
export function newExportToken(expiresAt: Date, uuid: string, format: ExportFormat = "bundle"): string {
	const base = `${Math.floor(expiresAt.getTime() / 1000)}-${uuid}`;
	return format === "bundle" ? base : `${base}.${EXPORT_FILE[format].ext}`;
}

/** The object key of `token` for `orgId`'s `userId`: the token's base, with its format's extension. */
export function exportObjectKey(orgId: string, userId: string, token: string): string {
	const parsed = parseExportToken(token);
	const base = parsed?.base ?? token;
	return `${orgId}/${userId}/${base}.${EXPORT_FILE[parsed?.format ?? "bundle"].ext}`;
}

/**
 * The file name a download is saved under, from its format and the day (UTC) it was prepared — what
 * the download route can rebuild from the token alone, so the name the Export window shows is the
 * name the browser saves.
 */
export function exportFileName(format: ExportFormat, day: string): string {
	if (format === "pdf") return `alethia-evidence-summary-${day}.pdf`;
	if (format === "csv") return `alethia-evidence-checks-${day}.csv`;
	return `alethia-evidence-${day}.zip`;
}
