// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the two public contact-sales routes (#8227) share: which browser origins may call them, and the
// answers they give. The marketing site's form posts here from the browser, so the routes answer CORS
// for the marketing origins only (`ENTERPRISE_INTAKE_ORIGINS`, comma-separated, default the marketing
// site). A request whose `Origin` is another site is refused; one with no `Origin` (a server calling)
// is admitted, and still has to pass the Turnstile check and the rate limits.

import { NextResponse } from "next/server";

/** The marketing origins when `ENTERPRISE_INTAKE_ORIGINS` is unset. */
const DEFAULT_ORIGINS = ["https://alethialabs.io", "https://www.alethialabs.io"];

/** The origins allowed to call the public intake. */
export function intakeOrigins(raw: string | undefined = process.env.ENTERPRISE_INTAKE_ORIGINS): string[] {
	const listed = (raw ?? "")
		.split(",")
		.map((o) => o.trim().replace(/\/+$/, ""))
		.filter((o) => o.startsWith("https://") || o.startsWith("http://localhost"));
	return listed.length > 0 ? listed : DEFAULT_ORIGINS;
}

/** The request's `Origin`, when it is allowed; `undefined` when it sent none; null when it is refused. */
export function allowedOrigin(req: Request): string | null | undefined {
	const origin = req.headers.get("origin");
	if (!origin) return undefined;
	return intakeOrigins().includes(origin) ? origin : null;
}

/** The CORS headers for an allowed origin. */
function corsHeaders(origin: string | undefined): Record<string, string> {
	return origin
		? {
				"access-control-allow-origin": origin,
				"access-control-allow-methods": "POST, OPTIONS",
				"access-control-allow-headers": "content-type",
				"access-control-max-age": "600",
				vary: "origin",
			}
		: {};
}

/** A JSON answer, never cached, with CORS for `origin`. */
export function intakeAnswer(body: unknown, status: number, origin: string | undefined): NextResponse {
	return NextResponse.json(body, { status, headers: { "cache-control": "no-store", ...corsHeaders(origin) } });
}

/** The preflight answer. */
export function intakePreflight(req: Request): NextResponse {
	const origin = allowedOrigin(req);
	if (origin === null) return new NextResponse(null, { status: 403 });
	return new NextResponse(null, { status: 204, headers: corsHeaders(origin) });
}
