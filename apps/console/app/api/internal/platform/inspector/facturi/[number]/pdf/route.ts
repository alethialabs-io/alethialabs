// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Inspector read view (#9136; Наредба Н-18, чл. 52с, ал. 3): the stored PDF of one фактура or credit
// note, by its ten-digit number. The bytes are checked against the SHA-256 recorded when the document
// was issued, and the hash travels with them (`x-content-sha256`); a PDF that does not match is not
// served (409) — the inspector is never handed a file that differs from the one issued. GET only. One
// read-log row per read, naming the number (lib/inspector/serve.ts).

import { z } from "zod";
import { badQuery, serveInspectorRead } from "@/lib/inspector/serve";
import { checkPdf, readFacturaPdfRef } from "@/lib/inspector/views";
import { storage } from "@/lib/storage";
import { INVOICE_PDF_BUCKET } from "@/lib/storage/invoice-pdf";

export const dynamic = "force-dynamic";

const numberParam = z.object({ number: z.string().regex(/^\d{10}$/, "a document number is ten digits") });

/** The stored PDF of document `number`, with its SHA-256. */
export async function GET(req: Request, { params }: { params: Promise<{ number: string }> }): Promise<Response> {
	const raw = await params;
	return serveInspectorRead(req, "factura_pdf", async (db) => {
		const parsed = numberParam.safeParse(raw);
		if (!parsed.success) return badQuery(parsed.error);
		const { number } = parsed.data;
		const ref = await readFacturaPdfRef(db, number);
		const bytes = ref ? await storage.get(INVOICE_PDF_BUCKET, ref.pdfKey) : null;
		if (!ref || !bytes) {
			return { body: { error: "no stored PDF for this document" }, status: 404, rowCount: 0, periodFrom: null, periodTo: null, subject: number };
		}
		const check = checkPdf(bytes, ref.pdfSha256);
		if (!check.ok) {
			return {
				body: { error: "the stored PDF does not match the SHA-256 recorded at issue", recorded: check.recorded, actual: check.actual },
				status: 409,
				rowCount: 0,
				periodFrom: null,
				periodTo: null,
				subject: number,
			};
		}
		const pdf = new Response(new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), {
			status: 200,
			headers: {
				"content-type": "application/pdf",
				"content-disposition": `attachment; filename="${number}.pdf"`,
				"x-content-sha256": check.sha256,
				"cache-control": "no-store",
			},
		});
		return { body: pdf, rowCount: 1, periodFrom: null, periodTo: null, subject: number };
	});
}

