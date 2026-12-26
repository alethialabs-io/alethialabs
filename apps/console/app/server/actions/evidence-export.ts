"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Prepares an Evidence export bundle (S10 v1, lib/evidence/export-bundle.ts).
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
import { getOrgSigningKeys } from "@/lib/queries/signing";
import { storage } from "@/lib/storage";
import {
	EVIDENCE_EXPORT_BUCKET,
	EVIDENCE_EXPORT_TTL_MS,
	exportObjectKey,
	newExportToken,
} from "@/lib/storage/evidence-export";

/** How many bundles one person may prepare per organization in an hour. */
const EXPORTS_PER_HOUR = 10;

const exportInput = z
	.object({
		scope: z.enum(["env", "prod", "all"]),
		environmentId: z.string().uuid().optional(),
	})
	.refine((v) => v.scope !== "env" || v.environmentId !== undefined, { message: "Choose an environment." });

/** Builds the bundle for `scope`, stores it for 24 hours, and returns where to download it. */
export async function prepareEvidenceExportAction(raw: z.input<typeof exportInput>) {
	return defineAction({
		input: exportInput,
		run: async ({ input }) => {
			const actor = await authorize("view", { type: "org" });
			const rate = await checkRateLimit(`evidence-export:${actor.orgId}:${actor.userId}`, EXPORTS_PER_HOUR, 3_600_000);
			if (!rate.ok) throw new ActionRefusal("conflict", "You have prepared 10 bundles in the last hour. Try again later.");
			const projectIds = await viewableProjectIds(actor);
			const envs = await queryExportEnvironments(actor.orgId, projectIds, input.scope, input.environmentId ?? null);
			if (envs.length === 0) throw new ActionRefusal("not-found", "There is nothing to export in this scope.");
			if (envs.length > EXPORT_LIMITS.environments) {
				throw new ActionRefusal("conflict", "That is more than 100 environments. Export one environment, or production only.");
			}
			const ids = envs.map((e) => e.environmentId);
			const receiptRows = await queryExportReceipts(actor.orgId, ids);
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
				const drift = await queryExportDriftChecks(actor.orgId, e.environmentId);
				environments.push({ ...e, receipts: byEnv.get(e.environmentId) ?? [], driftChecks: drift.checks, driftChecksCapped: drift.capped });
			}
			const [exceptions, trusted, orgKeys] = await Promise.all([
				queryExportExceptions(actor.orgId, ids),
				readTrustedSigningKeys(actor),
				withActorScope(actor, (tx) => getOrgSigningKeys(tx, actor.orgId)),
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

			const now = new Date();
			const bundle = buildEvidenceBundle({ scope: input.scope, generatedAt: now, environments, exceptions, keys });
			if (bundle.zip.byteLength > EXPORT_LIMITS.bytes) {
				throw new ActionRefusal("conflict", "That bundle would be over 64 MiB. Export one environment, or production only.");
			}
			const expiresAt = new Date(now.getTime() + EVIDENCE_EXPORT_TTL_MS);
			const token = newExportToken(expiresAt, randomUUID());
			await storage.put(EVIDENCE_EXPORT_BUCKET, exportObjectKey(actor.orgId, actor.userId, token), bundle.zip, "application/zip");

			recordActivity(actor, "evidence.exported", { type: "org", id: actor.orgId }, {
				reason: `${input.scope}: ${bundle.environments} environments, ${bundle.receipts} receipts`,
			});
			return {
				token,
				fileName: bundle.fileName,
				environments: bundle.environments,
				receipts: bundle.receipts,
				sizeBytes: bundle.zip.byteLength,
				expiresAt: expiresAt.toISOString(),
			};
		},
	})(raw);
}
