"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Prepares an Evidence export (S10 v1) in the format the person chose (Evidence beta addition, ruled
// 2026-12-29): the proof bundle (lib/evidence/export-bundle.ts), which now also carries the PDF
// summary and the CSV of every check; the PDF summary alone (lib/evidence/summary-pdf.tsx); or the CSV
// of every check alone (`checksCsv`). All three come from the one summary-sheet read, so they agree.
//
// WHO MAY: anyone who may view the organization's evidence — the bundle holds exactly what its author
// can see on the page (the same project visibility as `evidence.page`), so it discloses nothing new.
// It is still a hand-over of records, so every export is an activity entry naming who exported what.
//
// LIMITS: synchronous, so bounded (`EXPORT_LIMITS`): over 100 environments, 500 receipts or 64 MiB it
// refuses with a sentence that says to narrow the scope, rather than build something half-done.
//
// RATE: at most EXPORTS_PER_HOUR per person per organization (`checkRateLimit`, the shared bucket
// table, fail-closed): each export reads up to 500 receipts and writes up to 64 MiB, synchronously.
// Expired bundles are deleted when their link is opened; a bucket lifecycle rule that expires objects
// after a day is the ops follow-up that removes the ones nobody opens.
//
// WHERE IT GOES: object storage for 24 hours under a key bound to the author's org and user
// (lib/storage/evidence-export.ts); the download route rebuilds that key from the session.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { authorize } from "@/lib/authz/guard";
import { withActorScope } from "@/lib/db";
import { buildEvidenceBundle, EXPORT_LIMITS, type BundleEnvironment, type BundleReceipt } from "@/lib/evidence/export-bundle";
import { readTrustedSigningKeys } from "@/lib/evidence/trusted-keys";
import { checkRateLimit } from "@/lib/rate-limit";
import { viewableProjectIds } from "@/lib/jobs/visibility";
import {
	queryExportDriftChecks,
	queryExportEnvironments,
	queryExportExceptions,
	queryExportReceipts,
} from "@/lib/queries/evidence-export";
import { queryOrgEvidence } from "@/lib/queries/evidence";
import { getOrgSigningKeys } from "@/lib/queries/signing";
import { exportCut } from "@/lib/evidence/as-of";
import { renderSummaryPdf } from "@/lib/evidence/summary-pdf";
import { checksCsv, summarySheet, summarySheetCsv } from "@/lib/evidence/summary-sheet";
import { storage } from "@/lib/storage";
import {
	EVIDENCE_EXPORT_BUCKET,
	EVIDENCE_EXPORT_TTL_MS,
	EXPORT_FILE,
	EXPORT_FORMATS,
	exportFileName,
	exportObjectKey,
	newExportToken,
} from "@/lib/storage/evidence-export";

/** How many bundles one person may prepare per organization in an hour. */
const EXPORTS_PER_HOUR = 10;

const exportInput = z
	.object({
		/** What to prepare: the proof bundle, the PDF summary, or the CSV of every check. Bundle when absent. */
		format: z.enum(EXPORT_FORMATS).default("bundle"),
		scope: z.enum(["env", "prod", "all"]),
		environmentId: z.string().uuid().optional(),
		/** "As of" a day: the day as the reader named it, and the instant it ends in their time zone. */
		asOf: z
			.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), at: z.string().datetime({ offset: true }) })
			.optional(),
	})
	.refine((v) => v.scope !== "env" || v.environmentId !== undefined, { message: "Choose an environment." });

/** Builds the export for `format` and `scope`, stores it for 24 hours, and returns where to download it. */
export async function prepareEvidenceExportAction(raw: z.input<typeof exportInput>) {
	return defineAction({
		input: exportInput,
		run: async ({ input }) => {
			const actor = await authorize("view", { type: "org" });
			const rate = await checkRateLimit(`evidence-export:${actor.orgId}:${actor.userId}`, EXPORTS_PER_HOUR, 3_600_000);
			if (!rate.ok) throw new ActionRefusal("conflict", "You have prepared 10 exports in the last hour. Try again later.");
			const projectIds = await viewableProjectIds(actor);
			// As of a day: what had happened by its end. A day not yet over reads as of now. The label is
			// decided here from the cut itself, never taken from the browser as written.
			const now = new Date();
			const cut = exportCut(input.asOf, now);
			if (!cut) throw new ActionRefusal("conflict", "That date does not match the moment it ends. Choose the date again.");
			const at = cut.at;
			const envs = await queryExportEnvironments(actor.orgId, projectIds, input.scope, input.environmentId ?? null);
			if (envs.length === 0) throw new ActionRefusal("not-found", "There is nothing to export in this scope.");
			if (envs.length > EXPORT_LIMITS.environments) {
				throw new ActionRefusal("conflict", "That is more than 100 environments. Export one environment, or production only.");
			}
			const ids = envs.map((e) => e.environmentId);
			const inScope = new Set(ids);
			const asOfDay = cut.day;
			// The summary sheet's read: the same roll-up the page and its "as of" view read. Every format
			// is derived from it, so the PDF, both CSVs and the preview cannot disagree.
			const standing = await queryOrgEvidence(actor.orgId, projectIds, at ?? now);
			const inScopeRows = standing.rows.filter((r) => inScope.has(r.environmentId));
			const columns = summarySheet(inScopeRows, standing.waivers);
			const checks = checksCsv(inScopeRows, standing.waivers);
			const summaryPdf = () => renderSummaryPdf({ columns, scope: input.scope, asOfDay, generatedAt: now });

			const expiresAt = new Date(now.getTime() + EVIDENCE_EXPORT_TTL_MS);
			const token = newExportToken(expiresAt, randomUUID(), input.format);
			const key = exportObjectKey(actor.orgId, actor.userId, token);
			const asOfIso = (at ?? now).toISOString();

			if (input.format !== "bundle") {
				const data = input.format === "pdf" ? await summaryPdf() : new TextEncoder().encode(checks.csv);
				if (data.byteLength > EXPORT_LIMITS.bytes) {
					throw new ActionRefusal("conflict", "That file would be over 64 MiB. Export one environment, or production only.");
				}
				await storage.put(EVIDENCE_EXPORT_BUCKET, key, data, EXPORT_FILE[input.format].type);
				recordActivity(actor, "evidence.exported", { type: "org", id: actor.orgId }, {
					reason: `${input.format} ${input.scope} as of ${asOfIso}: ${columns.length} environments`,
				});
				return {
					format: input.format,
					token,
					fileName: exportFileName(input.format, now.toISOString().slice(0, 10)),
					environments: columns.length,
					receipts: 0,
					rows: input.format === "csv" ? checks.rows : 0,
					sizeBytes: data.byteLength,
					asOfDay,
					expiresAt: expiresAt.toISOString(),
				};
			}

			const receiptRows = await queryExportReceipts(actor.orgId, ids, at);
			if (receiptRows.length > EXPORT_LIMITS.receipts) {
				throw new ActionRefusal("conflict", "That is more than 500 receipts. Export one environment, or production only.");
			}
			const byEnv = new Map<string, BundleReceipt[]>();
			for (const r of receiptRows) {
				if (!r.environmentId) continue;
				const list = byEnv.get(r.environmentId) ?? [];
				list.push({ jobId: r.jobId, jobType: "DEPLOY", at: (r.completedAt ?? r.createdAt).toISOString(), raw: r.raw });
				byEnv.set(r.environmentId, list);
			}
			const environments: BundleEnvironment[] = [];
			for (const e of envs) {
				const drift = await queryExportDriftChecks(actor.orgId, e.environmentId, at);
				environments.push({ ...e, receipts: byEnv.get(e.environmentId) ?? [], driftChecks: drift.checks, driftChecksCapped: drift.capped });
			}
			const [exceptions, trusted, orgKeys, pdf] = await Promise.all([
				queryExportExceptions(actor.orgId, ids, at),
				readTrustedSigningKeys(actor),
				withActorScope(actor, (tx) => getOrgSigningKeys(tx, actor.orgId)),
				summaryPdf(),
			]);
			const dates = new Map(orgKeys.map((k) => [k.keyId, k]));
			const keys = trusted.map((k) => {
				const d = dates.get(k.key_id);
				return {
					keyId: k.key_id,
					publicKey: k.public_key,
					algorithm: k.algorithm,
					source: k.source,
					...(d ? { createdAt: d.createdAt, verifiedAt: d.verifiedAt, active: d.active } : {}),
				};
			});

			const bundle = buildEvidenceBundle({
				scope: input.scope,
				generatedAt: now,
				asOf: { day: asOfDay, at: asOfIso },
				summaryCsv: summarySheetCsv(columns, asOfDay),
				summaryPdf: pdf,
				checksCsv: checks.csv,
				environments,
				exceptions,
				keys,
			});
			if (bundle.zip.byteLength > EXPORT_LIMITS.bytes) {
				throw new ActionRefusal("conflict", "That bundle would be over 64 MiB. Export one environment, or production only.");
			}
			await storage.put(EVIDENCE_EXPORT_BUCKET, key, bundle.zip, EXPORT_FILE.bundle.type);

			recordActivity(actor, "evidence.exported", { type: "org", id: actor.orgId }, {
				reason: `${input.scope} as of ${asOfIso}: ${bundle.environments} environments, ${bundle.receipts} receipts`,
			});
			return {
				format: input.format,
				token,
				fileName: bundle.fileName,
				environments: bundle.environments,
				receipts: bundle.receipts,
				rows: 0,
				sizeBytes: bundle.zip.byteLength,
				asOfDay,
				expiresAt: expiresAt.toISOString(),
			};
		},
	})(raw);
}
