// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8081): one Enterprise activation. Gate and authority: ../../shared.ts.

import { NextResponse } from "next/server";
import { readActivation } from "@/lib/enterprise-plan/activations";
import { enterpriseStaffCaller, fresh } from "../../shared";
import { activationIdParam } from "./shared";

export const dynamic = "force-dynamic";

/** Reads one activation. Answers `{ activation }`, or 404. */
export async function GET(req: Request, { params }: { params: Promise<{ activationId: string }> }): Promise<NextResponse> {
	const caller = await enterpriseStaffCaller(req, undefined, "read");
	if (caller.refused) return caller.refused;
	const id = activationIdParam.safeParse((await params).activationId);
	if (!id.success) return NextResponse.json({ error: "Not an activation id." }, { status: 400 });
	const activation = await readActivation(id.data);
	if (!activation) return fresh({ error: "not_found" }, 404);
	return fresh({ activation });
}
