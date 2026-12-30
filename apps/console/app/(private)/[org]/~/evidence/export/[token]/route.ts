// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Downloads a prepared Evidence export (S10): the proof bundle, the PDF summary or the CSV of every
// check — the token says which.
//
// The request names only a token (`<expiry epoch>-<uuid>`); the object key is rebuilt from the
// signed-in session's org and user (lib/storage/evidence-export.ts), so only the person who prepared
// the file, in the org they prepared it in, can fetch it. The gate is the one the export itself
// passed — `view` on the organization. A file past its 24 hours is deleted on sight and answered
// 410; a token that is not one, or a key that holds nothing, 404. Never cached, never referred.

import { authorize } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { errorDigest } from "@/lib/errors";
import { storage } from "@/lib/storage";
import { EVIDENCE_EXPORT_BUCKET, EXPORT_FILE, exportFileName, exportObjectKey, parseExportToken } from "@/lib/storage/evidence-export";

/** A short plain answer with no caching. */
function plain(status: number, body: string): Response {
	return new Response(`${body}\n`, {
		status,
		headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
	});
}

/** Serves the export `token` names to the person who prepared it. */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
	const { token } = await params;
	let actor: Awaited<ReturnType<typeof authorize>>;
	try {
		actor = await authorize("view", { type: "org" });
	} catch (err) {
		if (err instanceof ForbiddenError) return plain(403, "You cannot download this export.");
		// A non-member of the org this address names: answered as the unknown org it looks like (#6113).
		if ((errorDigest(err) ?? "").startsWith("NEXT_HTTP_ERROR_FALLBACK;404")) return plain(404, "Not found.");
		return plain(401, "Sign in to download this export.");
	}

	const parsed = parseExportToken(token);
	if (parsed === null) return plain(404, "Not found.");
	const { expiry, format } = parsed;
	const key = exportObjectKey(actor.orgId, actor.userId, token);
	if (Date.now() > expiry) {
		await storage.del(EVIDENCE_EXPORT_BUCKET, key).catch(() => undefined);
		return plain(410, "This export has expired. Prepare a new one from the Evidence page.");
	}
	const body = await storage.get(EVIDENCE_EXPORT_BUCKET, key);
	if (!body) return plain(404, "Not found.");
	const day = new Date(expiry - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	const type = EXPORT_FILE[format].type;
	return new Response(new Blob([new Uint8Array(body)], { type }), {
		status: 200,
		headers: {
			"Content-Type": type,
			"Content-Disposition": `attachment; filename="${exportFileName(format, day)}"`,
			"Content-Length": String(body.byteLength),
			"Cache-Control": "private, no-store",
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
