// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The QR code of an e-shop document (Наредба Н-18 чл. 52о, ал. 1, т. 6; Прил. 18а) as a module matrix
// and as one SVG path the PDF draws. The payload (eshop.ts `qrPayload`) is printable ASCII, which is
// byte-identical in ISO/IEC 8859-5, the encoding Прил. 18а names; it is handed to the encoder as
// those bytes, so the code is in byte mode with exactly them. Error correction M, no quiet zone in the
// matrix (the PDF leaves the margin). The encoder (uqr, MIT) is deterministic, so the same payload
// gives the same matrix, and the PDF stays reproducible.

import { encode } from "uqr";

/** Printed size of the code in PDF points: 72 pt = 25.4 mm, above the 18 × 18 mm minimum of Прил. 18а. */
export const QR_PRINT_SIZE_PT = 72;

/** The QR modules of `payload`, row by row, `true` for dark. Throws on a non-ASCII payload. */
export function qrMatrix(payload: string): boolean[][] {
	const bytes = Array.from(payload, (ch) => {
		const code = ch.charCodeAt(0);
		if (code < 0x20 || code > 0x7e) throw new Error("the QR payload must be printable ASCII (ISO/IEC 8859-5 compatible)");
		return code;
	});
	return encode(bytes, { ecc: "M", border: 0 }).data;
}

/** The dark modules of `matrix` as one SVG path, one unit square per module. */
export function qrPath(matrix: boolean[][]): string {
	const parts: string[] = [];
	matrix.forEach((row, y) => {
		row.forEach((dark, x) => {
			if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
		});
	});
	return parts.join("");
}
