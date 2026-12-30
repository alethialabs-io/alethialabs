// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { asRecord } from "@/lib/records";
import { getServiceDb } from "@/lib/db";
import {
	connectorCredentials,
	connectors,
	jobs,
	runners,
} from "@/lib/db/schema";
import { markFailed } from "@/lib/connectors/health";
import { decryptSecret } from "@/lib/crypto/secrets";
import { recordClaimLatency } from "@/lib/observability/metrics";
import { markJobSpan } from "@/lib/observability/trace";
import { verifyRunnerToken } from "@/lib/runners/auth";
import { claimGrantFor } from "@/lib/runners/claim-grants";
import { loadClaimIdentity } from "@/lib/runners/claim-identity";
import {
	issueLifecycleRunnerToken,
	snapshotWithRunnerToken,
} from "@/lib/runners/lifecycle-token";
import { verifySnapshot } from "@/lib/runners/snapshot-sig";
import { designFileBundleForClaim } from "@/lib/storage/design-file-bundle";
import { failClaimedJob } from "@/lib/jobs/fail-at-claim";
import { recordJobFailed } from "@/lib/jobs/job-failed";
import { log } from "@/lib/observability/log";
import {
	RUNNER_CAPABILITIES_HEADER,
	parseRunnerCapabilities,
	refusalForRunner,
	snapshotForRunner,
} from "@/lib/runners/snapshot-capabilities";
import { MANAGED_RUNNER_OUTDATED_EVENT, raisePlatformAbuseAlert } from "@/lib/abuse/platform-alert";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Extracts the pluggable provider slugs a job's project references, from the
 * identifier-only config_snapshot (dns/secrets/registry/helm_registry/observability). Returns
 * the unique non-native slugs so we know which credentials to attach.
 */
function referencedConnectorSlugs(snapshot: unknown): string[] {
	const slugs = new Set<string>();
	const add = (v: unknown) => {
		if (typeof v === "string" && v && v !== "native") slugs.add(v);
	};
	if (snapshot && typeof snapshot === "object") {
		const s = asRecord(snapshot);
		const dns = asRecord(s.dns);
		add(dns?.provider);
		const obs = asRecord(s.observability);
		add(obs?.provider);
		for (const key of ["secrets", "container_registries", "helm_registries"]) {
			const arr = s[key];
			if (Array.isArray(arr)) {
				for (const item of arr) {
					if (item && typeof item === "object") {
						add(asRecord(item).provider);
					}
				}
			}
		}
	}
	return [...slugs];
}

/** The logger for one claimed job. */
function claimLog(jobId: string) {
	return log.child({ component: "job-claim", job_id: jobId });
}

/**
 * The answer when a claim-time refusal found the job no longer CLAIMED by this runner — a person
 * cancelled it in between (lib/jobs/fail-at-claim.ts). The job already ended, so nothing is failed,
 * no failure side effect runs, and the runner is handed no job.
 */
function leftClaimed(jobId: string): NextResponse {
	claimLog(jobId).info("Job left CLAIMED before the claim could fail it; leaving its status as it is");
	return NextResponse.json({ job: null });
}

/**
 * Claims the next job for the calling runner and returns it with the secrets its job type is
 * GRANTED (lib/runners/claim-grants.ts): the decrypted cloud identity and connector credentials are
 * attached only where that type's allow-list row says so, and an unknown type gets the row alone.
 */
export async function POST(req: Request) {
	const { runnerId, tokenHash, operator: runnerOperator, error: authError } =
		await verifyRunnerToken(req);
	if (authError) return authError;

	try {
		const db = getServiceDb();

		const [runner] = await db
			.select({
				cloud_identity_id: runners.cloud_identity_id,
			})
			.from(runners)
			.where(eq(runners.id, runnerId))
			.limit(1);

		// The capabilities this runner advertised (lib/runners/snapshot-capabilities.ts). They go INTO
		// the claim, which stamps them on runners.capabilities and leaves a job needing one this runner
		// lacks QUEUED while a live runner in the job's pool has it (programmables.sql,
		// live_runner_has_capabilities). Joined into one text value and split in SQL, because a JS array
		// in a drizzle `sql` template expands into a list of parameters, not one array. A capability name
		// never contains a comma.
		const capabilities = parseRunnerCapabilities(req.headers.get(RUNNER_CAPABILITIES_HEADER));
		const capabilityList = [...capabilities].join(",");

		// claim_next_job atomically claims + returns the row, but raw execute over the
		// prepare:false client yields Postgres-format timestamp strings the runner can't
		// decode (it wants RFC3339). Use it only for the id, then re-read via a typed
		// select so Drizzle maps timestamptz → Date → ISO in the JSON response.
		const claimed = await db.execute<{ id: string }>(
			sql`select id from claim_next_job(${runnerId}::uuid, ${tokenHash}, ${runner?.cloud_identity_id ?? null}::uuid, string_to_array(${capabilityList}::text, ','))`,
		);

		const claimedId = claimed[0]?.id;
		if (!claimedId) {
			return NextResponse.json({ job: null });
		}

		const [job] = await db
			.select()
			.from(jobs)
			.where(eq(jobs.id, claimedId))
			.limit(1);
		if (!job) {
			return NextResponse.json({ job: null });
		}

		// claim_next_job FAILED this job instead of claiming it: an organization whose gift or Enterprise
		// contract ended, past its own runners' wind-down, queued a job only this runner could run, and
		// that job type is not one a lapsed organization may always run (programmables.sql,
		// lapsed_claim_verdict). The row already carries the reason the console shows; finish the
		// failure as a runner-reported one is finished, and hand the runner no job.
		if (job.status === "FAILED") {
			await recordJobFailed(db, job.id, job, job.error_message, claimLog(job.id));
			return NextResponse.json({ job: null });
		}

		// Authenticity gate (Phase A): the config_snapshot the runner provisions from must carry a
		// valid signature (or be a legacy/unsigned row — verifySnapshot no-ops then). A mismatch means
		// the row was tampered after enqueue; fail the (already-claimed) job so it can't hang, and
		// refuse to serve it. Signing is off when no key is configured, so this never blocks by default.
		if (!verifySnapshot(job.config_snapshot, job.config_snapshot_sig)) {
			const reason =
				"config_snapshot signature verification failed — the snapshot was modified after enqueue";
			if (!(await failClaimedJob(db, job.id, runnerId, reason))) return leftClaimed(job.id);
			// The rest of a failure (env, promotion, alert, scan row), as a runner-reported one gets.
			await recordJobFailed(db, job.id, job, reason, claimLog(job.id));
			console.error(
				`[claim] config_snapshot signature mismatch for job ${job.id} — failed the job`,
			);
			return NextResponse.json(
				{ error: "config_snapshot signature verification failed" },
				{ status: 409 },
			);
		}

		// A runner is served only snapshot keys it reads (lib/runners/snapshot-capabilities.ts). One
		// case cannot be served safely by stripping — a DEPLOY with an OCI BYO chart to a runner that
		// does not read the marker. claim_next_job does not hand such a job to such a runner, except in
		// three cases, and each lands here and fails with the fix in its reason: the job is ASSIGNED to
		// this runner (no other runner may take it), no live runner in the job's pool advertises the
		// capability (nobody else could run it), or the SQL reading of the snapshot
		// (job_required_capabilities) ever disagrees with this one — the defence this check is kept for.
		const operator = runnerOperator === "managed" ? "managed" : "self";
		const capabilityRefusal = refusalForRunner(job.job_type, job.config_snapshot, capabilities, operator);
		if (capabilityRefusal) {
			// A managed runner that cannot run a job means Alethia's pool is behind the console: the person
			// is told to run it again shortly, and Alethia is told to roll the pool.
			if (operator === "managed") {
				raisePlatformAbuseAlert({
					event: MANAGED_RUNNER_OUTDATED_EVENT,
					subject: runnerId,
					title: "Managed runner refused a job it cannot run",
					summary: `Managed runner ${runnerId} was refused job ${job.id}: ${capabilityRefusal}`,
					severity: "critical",
				});
			}
			if (!(await failClaimedJob(db, job.id, runnerId, capabilityRefusal))) return leftClaimed(job.id);
			await recordJobFailed(db, job.id, job, capabilityRefusal, claimLog(job.id));
			return NextResponse.json({ error: capabilityRefusal }, { status: 409 });
		}

		// Telemetry (no-op unless an OTLP endpoint is configured): record how long this job
		// waited in QUEUED before being claimed, and emit the console's "claim" span anchored
		// to the job's traceparent so it joins the runner's spans in one distributed trace.
		recordClaimLatency(
			job.provider,
			(Date.now() - job.created_at.getTime()) / 1000,
		);
		markJobSpan("console.job.claim", job.traceparent, {
			"alethia.job_id": job.id,
			"alethia.job_type": job.job_type,
			provider: job.provider ?? "unknown",
		});

		// A runner-lifecycle job's target token is minted now, for this claim, and rides only in this
		// response (lib/runners/lifecycle-token.ts) — the stored snapshot never carries it.
		const tokenIssue = await issueLifecycleRunnerToken(db, job, runnerId);
		if (tokenIssue.kind === "refused") {
			const reason = `Runner token handoff refused: ${tokenIssue.reason}`;
			if (!(await failClaimedJob(db, job.id, runnerId, reason))) return leftClaimed(job.id);
			await recordJobFailed(db, job.id, job, reason, claimLog(job.id));
			return NextResponse.json({ error: reason }, { status: 409 });
		}
		const issuedSnapshot =
			tokenIssue.kind === "issued"
				? snapshotWithRunnerToken(job.config_snapshot, tokenIssue.token)
				: job.config_snapshot;
		// A runner decodes the snapshot strictly, so it is served only the keys it says it reads
		// (lib/runners/snapshot-capabilities.ts). One that predates the header gets the snapshot as it
		// was before those keys existed. The stored row — and the signature checked above — are untouched.
		const servedJob = {
			...job,
			config_snapshot: snapshotForRunner(issuedSnapshot, capabilities),
		};

		// Least privilege (#5308): what rides along with the row is decided per job type by an
		// allow-list, not by what the snapshot happens to reference. A MINT_KUBECONFIG job carries
		// the latest DEPLOY's snapshot but is granted no connector credential; a job type this build
		// does not know is granted nothing at all.
		const grant = claimGrantFor(job.job_type);

		let cloud_identity = null;
		if (grant.cloudIdentity && job.cloud_identity_id) {
			// By id AND the job's tenancy (#5479): an identity from another tenant is never sent,
			// whatever id the row carries.
			const identity = await loadClaimIdentity(db, {
				cloud_identity_id: job.cloud_identity_id,
				org_id: job.org_id,
				user_id: job.user_id,
			});

			if (identity) {
				const c = identity.credentials;
				// Token clouds (DigitalOcean/Hetzner/Civo) store the token encrypted;
				// decrypt it here so the plaintext only ever leaves to the runner.
				let apiToken = "";
				if (c.token) {
					try {
						apiToken = decryptSecret(c.token).api_token ?? "";
					} catch (e) {
						claimLog(job.id).error("Failed to decrypt cloud token for identity", {
							cloud_identity_id: job.cloud_identity_id,
							err: e,
						});
					}
				}
				// Hetzner Object Storage S3 keys (distinct from the Cloud API token) — decrypted
				// here so the plaintext only ever leaves to the runner, which exports them as
				// HETZNER_S3_ACCESS_KEY / HETZNER_S3_SECRET_KEY for the minio provider.
				let s3AccessKey = "";
				let s3SecretKey = "";
				if (grant.objectStorageKeys && c.s3_access_key) {
					try {
						s3AccessKey = decryptSecret(c.s3_access_key).access_key ?? "";
					} catch (e) {
						claimLog(job.id).error("Failed to decrypt S3 access key for identity", {
							cloud_identity_id: job.cloud_identity_id,
							err: e,
						});
					}
				}
				if (grant.objectStorageKeys && c.s3_secret_key) {
					try {
						s3SecretKey = decryptSecret(c.s3_secret_key).secret_key ?? "";
					} catch (e) {
						claimLog(job.id).error("Failed to decrypt S3 secret key for identity", {
							cloud_identity_id: job.cloud_identity_id,
							err: e,
						});
					}
				}
				cloud_identity = {
					provider: identity.provider,
					role_arn: c.role_arn ?? "",
					external_id: c.external_id ?? "",
					// Alibaba keyless: the RAM OIDC provider ARN the runner passes to AssumeRoleWithOIDC.
					oidc_provider_arn: c.oidc_provider_arn ?? "",
					account_id: c.account_id ?? "",
					project_id: c.project_id ?? "",
					service_account_email: c.service_account_email ?? "",
					wif_config: c.wif_config ? JSON.stringify(c.wif_config) : "",
					tenant_id: c.tenant_id ?? "",
					client_id: c.client_id ?? "",
					subscription_id: c.subscription_id ?? "",
					// The resource-group scope: the runner deploys into this group (empty = subscription).
					resource_group: c.resource_group ?? "",
					api_token: apiToken,
					// Hetzner Object Storage S3 keys (empty for non-Hetzner or token-only Hetzner).
					s3_access_key: s3AccessKey,
					s3_secret_key: s3SecretKey,
					// Self-managed: no token stored here; the self-hosted runner reads it
					// from its own env (HCLOUD_TOKEN / CIVO_TOKEN / DIGITALOCEAN_ACCESS_TOKEN).
					self_managed: c.self_managed ?? false,
				};
			}
		}

		// Attach decrypted api_key credentials for the pluggable providers this
		// project references. Secrets live only here (claim time) — never in the
		// snapshot. Decryption failures degrade gracefully (the runner's Validate
		// surfaces the missing credential) rather than failing the whole claim.
		const connector_credentials: Array<{
			category: string;
			slug: string;
			credentials: Record<string, string>;
		}> = [];
		const slugs = grant.connectorCredentials
			? referencedConnectorSlugs(job.config_snapshot)
			: [];
		if (slugs.length > 0 && job.user_id) {
			// The runner may use the job creator's PERSONAL credential or one shared with
			// the job's ORG. Fetch both; dedupe per slug preferring the creator's personal.
			const rows = await db
				.select({
					slug: connectors.slug,
					category: connectors.category,
					credentials: connectorCredentials.credentials,
					scope: connectorCredentials.scope,
				})
				.from(connectorCredentials)
				.innerJoin(
					connectors,
					eq(connectors.id, connectorCredentials.connector_id),
				)
				.where(
					and(
						inArray(connectors.slug, slugs),
						// Creator's personal credential, plus the org's shared one when the job
						// carries an org (org_id is nullable on legacy/community rows).
						job.org_id
							? or(
									and(
										eq(connectorCredentials.user_id, job.user_id),
										eq(connectorCredentials.scope, "personal"),
									),
									and(
										eq(connectorCredentials.org_id, job.org_id),
										eq(connectorCredentials.scope, "org"),
									),
								)
							: and(
									eq(connectorCredentials.user_id, job.user_id),
									eq(connectorCredentials.scope, "personal"),
								),
					),
				);

			// Personal first so a creator's own credential wins over the shared one.
			rows.sort((a, b) => (a.scope === "personal" ? -1 : 1));
			const seen = new Set<string>();
			for (const row of rows) {
				if (seen.has(row.slug)) continue;
				seen.add(row.slug);
				const fields = { ...(row.credentials?.fields ?? {}) };
				try {
					if (row.credentials?.secret) {
						Object.assign(fields, decryptSecret(row.credentials.secret));
					}
				} catch (decErr) {
					claimLog(job.id).error("Failed to decrypt connector credential", {
						slug: row.slug,
						err: decErr,
					});
					// Durable connector health: a credential the runner can't use is a
					// real, point-of-use failure → emit system.connector.token_failed once.
					if (job.user_id) {
						void markFailed(
							{ userId: job.user_id, orgId: job.org_id ?? job.user_id },
							"api_key",
							row.slug,
							"credential could not be decrypted",
						);
					}
					continue;
				}
				connector_credentials.push({
					category: row.category,
					slug: row.slug,
					credentials: fields,
				});
			}
		}

		// A DESIGN_FILE job whose frozen inputs were too large to sit inline gets them here, from the
		// object store (lib/storage/design-file-bundle.ts). The runner checks them against the sha256
		// in the signed snapshot before use. A bundle the store does not hold fails the job now, with
		// that reason, rather than handing over a job that cannot start.
		let design_file_bundle: string | null = null;
		if (grant.designFileBundle) {
			try {
				design_file_bundle = await designFileBundleForClaim(job.config_snapshot);
			} catch (bundleErr) {
				const reason = `Design file bundle handoff failed: ${bundleErr instanceof Error ? bundleErr.message : "unreadable"}`;
				claimLog(job.id).error("Design file bundle handoff failed", { err: bundleErr });
				if (!(await failClaimedJob(db, job.id, runnerId, reason))) return leftClaimed(job.id);
				await recordJobFailed(db, job.id, job, reason, claimLog(job.id));
				return NextResponse.json({ error: reason }, { status: 409 });
			}
		}

		return NextResponse.json({
			job: servedJob,
			cloud_identity,
			connector_credentials,
			...(design_file_bundle === null ? {} : { design_file_bundle }),
		});
	} catch (err) {
		log.error("Claim error", { component: "job-claim", err });
		return NextResponse.json(
			{ error: "Internal Server Error" },
			{ status: 500 },
		);
	}
}
