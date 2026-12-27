// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { readTrustedSigningKeys } from "@/lib/evidence/trusted-keys";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { queryEvidencePosturePage } from "@/lib/queries/evidence-posture";
import { KEYSET_DEFAULT_LIMIT, KEYSET_MAX_LIMIT, keysetTextCursorSchema } from "@/lib/queries/keyset";
import { withSignatureVerdicts } from "@/lib/rpc/procedures/evidence";

/** The query `alethia verify list` sends: the Evidence page's filters and one keyset page. */
const evidenceListQuery = z.object({
	state: z.array(z.string().max(64)).max(32),
	project: z.array(z.uuid()).max(32),
	cloud: z.array(z.string().max(64)).max(32),
	search: z.string().max(200).optional(),
	cursor: keysetTextCursorSchema("uuid").optional(),
	limit: z.coerce.number().int().min(1).max(KEYSET_MAX_LIMIT).default(KEYSET_DEFAULT_LIMIT),
});

/**
 * Validates the query. Outside the handler on purpose: the OpenAPI drift test reads a `safeParse`
 * inside a handler as its BODY validator, and this route has no body.
 */
function parseEvidenceListQuery(raw: unknown) {
	return evidenceListQuery.safeParse(raw);
}

/** A repeatable parameter, also accepting comma-separated values. */
function many(values: readonly string[]): string[] {
	return values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
}

/** A single parameter; empty means absent. */
function one(value: string | null): string | undefined {
	return value === null || value === "" ? undefined : value;
}

/**
 * One environment as the CLI prints it: what the Evidence page's row and its chain say, without the
 * full per-control report, receipt body or drift details (`alethia verify show` and `verify receipt`
 * read those for one job).
 */
function toWire(row: EvidenceListRow) {
	return {
		environment_id: row.environmentId,
		environment_name: row.environmentName,
		project_id: row.projectId,
		project_name: row.projectName,
		stage: row.stage,
		provider: row.provider,
		region: row.region,
		attention: row.attention,
		states: row.states,
		destroyed: row.destroyed ?? false,
		verify: row.verify
			? {
					job_id: row.verify.jobId,
					job_type: row.verify.jobType,
					verdict: row.verify.verdict,
					evaluated_at: row.verify.evaluatedAt,
					has_receipt: row.verify.hasReceipt,
				}
			: null,
		applied: row.applied
			? { job_id: row.applied.jobId, applied_at: row.applied.appliedAt, applied_by: row.applied.appliedBy }
			: null,
		signature: row.signature
			? { ok: row.signature.ok, verified: row.signature.verified, trust: row.signature.trust, key_id: row.signature.keyId }
			: null,
		drift: row.drift ? { in_sync: row.drift.inSync, drifted: row.drift.drifted, scanned_at: row.drift.scannedAt } : null,
		security: row.security
			? {
					scanned: row.security.scanned,
					critical: row.security.critical,
					high: row.security.high,
					medium: row.security.medium,
					low: row.security.low,
					scanned_at: row.security.scannedAt,
				}
			: null,
		exceptions: row.exceptions.map((w) => ({ job_id: w.jobId, controls: w.controls, expiry: w.expiry })),
	};
}

/**
 * GET /api/cli/evidence — the Evidence page's environment list for `alethia verify list`: each
 * environment's verdict, the apply in force and whether its receipt's signature matches, drift,
 * security, and the exceptions in force on it. The page's own builder (`queryEvidencePosturePage`),
 * over the projects the caller may view (`cliViewableProjectIds`, the token's ceiling included), and
 * the page's own signature verdicts, over the trusted-key set read as this caller. Read-only.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { searchParams } = new URL(req.url);
	const parsed = parseEvidenceListQuery({
		state: many(searchParams.getAll("state")),
		project: many(searchParams.getAll("project")),
		cloud: many(searchParams.getAll("cloud")),
		search: one(searchParams.get("search")),
		cursor: one(searchParams.get("cursor")),
		limit: one(searchParams.get("limit")),
	});
	if (!parsed.success) {
		return NextResponse.json(
			{
				error: `Invalid query: ${parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")}. limit is 1 to ${KEYSET_MAX_LIMIT}; cursor is the next_cursor of the previous page.`,
			},
			{ status: 400 },
		);
	}
	const q = parsed.data;
	const projectIds = await cliViewableProjectIds(actor);
	const page = await withSignatureVerdicts(
		await queryEvidencePosturePage(
			actor.orgId,
			projectIds,
			{ search: q.search, state: q.state, project: q.project, cloud: q.cloud },
			{ cursor: q.cursor, limit: q.limit },
		),
		() => readTrustedSigningKeys(actor),
	);
	return NextResponse.json({ environments: page.rows.map(toWire), next_cursor: page.nextCursor });
}
