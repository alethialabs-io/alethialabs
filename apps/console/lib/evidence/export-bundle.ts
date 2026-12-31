// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence export bundle (S10 v1): a zip an organization can hand to an auditor.
//
// WHAT IT HOLDS, and nothing else:
//   receipts/<project>--<environment>/<job id>.json  each receipt EXACTLY as stored (the bytes the
//                                                     signature covers, so `alethia verify receipt`
//                                                     or any ed25519 tool checks it offline);
//   environments.json                                what is in scope, and per environment which
//                                                     receipts and how many drift checks;
//   drift-checks.json                                each environment's recent drift checks;
//   exceptions.json                                  the exceptions recorded on those environments;
//   keys/trusted-keys.json                           the PUBLIC keys receipts are checked against,
//                                                     with each org key's dates — never a private
//                                                     key, a key reference or a backend;
//   summary.csv                                      the summary sheet: checks by environment, as of
//                                                     the export's date (lib/evidence/summary-sheet.ts);
//   summary.pdf                                      the same sheet as a PDF to read (summary-pdf.tsx);
//   checks.csv                                       every check of every apply in force, one line each;
//   README.txt                                       what each file is and how to check a receipt;
//   SHA256SUMS                                       a `sha256sum -c` manifest of every file above.
//
// Pure: the server action reads, this assembles, the unit test reads the bytes.

import { manifest, type ExportFile, zipStore } from "@/lib/billing/factura/export";
import { slugifyOrEmpty } from "@/lib/utils/slugify";

/** The bundle refuses above these, rather than build something nobody can open (BUILD-NOTES). */
export const EXPORT_LIMITS = { environments: 100, receipts: 500, bytes: 64 * 1024 * 1024, driftChecksPerEnv: 100 } as const;

/** One receipt, as stored. */
export interface BundleReceipt {
	jobId: string;
	jobType: "PLAN" | "DEPLOY";
	at: string;
	/** The stored JSON text, byte for byte. */
	raw: string;
}

/** One environment's part of the bundle. */
export interface BundleEnvironment {
	environmentId: string;
	projectName: string;
	environmentName: string;
	stage: string;
	cloud: string | null;
	region: string;
	receipts: BundleReceipt[];
	driftChecks: { jobId: string; at: string; inSync: boolean; drifted: number }[];
	/** True when the environment has more drift checks than the bundle carries. */
	driftChecksCapped: boolean;
}

/** One recorded exception. */
export interface BundleException {
	jobId: string;
	environmentId: string | null;
	controls: string[];
	reason: string;
	by: string;
	expiry: string | null;
	endedAt: string | null;
	endedBy: string | null;
	endedNote: string | null;
	recordedAt: string;
}

/** A public key receipts are checked against, with its dates when it is the organization's. */
export interface BundleKey {
	keyId: string;
	publicKey: string;
	algorithm: string;
	source: string;
	createdAt?: string | null;
	verifiedAt?: string | null;
	active?: boolean | null;
}

/** What the bundle was asked to cover. */
export type BundleScope = "env" | "prod" | "all";

/** The assembled bundle. */
export interface EvidenceBundle {
	fileName: string;
	zip: Uint8Array;
	environments: number;
	receipts: number;
}

/** A path segment from a name: the console's one slugifier, capped at 60, never empty. */
function slug(value: string): string {
	return slugifyOrEmpty(value, 60) || "unnamed";
}

const README = `Alethia evidence bundle
=======================

What is here
- receipts/<project>--<environment>/<job>.json: each signed evidence receipt exactly as Alethia stored it.
  Its signature covers these bytes, so check it as it is: do not reformat the file.
- environments.json: the environments in this bundle and which receipts belong to each.
- drift-checks.json: each environment's recent drift checks (matched, or how many changes were found).
- exceptions.json: the exceptions recorded on these environments, with who ended any early.
- keys/trusted-keys.json: the public keys a receipt's signature is checked against. No private key is in this bundle.
- summary.csv: the summary sheet, checks by environment as they stood on the bundle's date (environments.json "asOf").
  "excepted" is a check that failed and was applied on a recorded exception; "gap" one that could not be judged.
- summary.pdf: the same summary sheet as a PDF, to read. It is not signed; the receipts are what you verify.
- checks.csv: every check of every apply in force on that date, one line each: environment, apply job, when it
  finished, the SHA-256 of the plan it ran, the check, its control id and the result.
- SHA256SUMS: run "sha256sum -c SHA256SUMS" in this folder to check that no file changed after export.

How to check a receipt
1. Find the receipt's key_id in keys/trusted-keys.json, or use the public_key the receipt carries.
2. Verify the receipt's ed25519 signature over its canonical body with that key.
   The Alethia CLI does both steps: alethia verify receipt <file>.
3. If the receipt has a "rekor" entry, its log index can be looked up in the public transparency log.

Drift checks compare the cloud with what was applied. They name resources and attribute names, never values.
`;

/** Assembles the bundle's files and the zip. Throws when a limit is crossed (the caller checks first). */
export function buildEvidenceBundle(input: {
	scope: BundleScope;
	generatedAt: Date;
	/** The day the bundle is "as of" (`YYYY-MM-DD`) and the instant it ends; absent means as of now. */
	asOf?: { day: string; at: string };
	/** The summary sheet, as CSV (lib/evidence/summary-sheet.ts). */
	summaryCsv?: string;
	/** The summary sheet, as PDF (lib/evidence/summary-pdf.tsx). */
	summaryPdf?: Uint8Array;
	/** Every check of every apply in force, as CSV (`checksCsv`). */
	checksCsv?: string;
	environments: readonly BundleEnvironment[];
	exceptions: readonly BundleException[];
	keys: readonly BundleKey[];
}): EvidenceBundle {
	const enc = new TextEncoder();
	const json = (value: unknown) => enc.encode(`${JSON.stringify(value, null, 2)}\n`);
	const files: ExportFile[] = [];
	const used = new Set<string>();
	const envEntries = input.environments.map((env) => {
		let dir = `receipts/${slug(env.projectName)}--${slug(env.environmentName)}`;
		if (used.has(dir)) dir = `${dir}-${env.environmentId.slice(0, 8)}`;
		used.add(dir);
		const receiptFiles = env.receipts.map((r) => {
			const name = `${dir}/${r.jobId}.json`;
			files.push({ name, data: enc.encode(r.raw) });
			return { jobId: r.jobId, jobType: r.jobType, at: r.at, file: name };
		});
		return {
			environmentId: env.environmentId,
			project: env.projectName,
			environment: env.environmentName,
			stage: env.stage,
			cloud: env.cloud,
			region: env.region,
			receipts: receiptFiles,
			driftChecks: env.driftChecks.length,
			driftChecksCapped: env.driftChecksCapped,
		};
	});
	files.push({
		name: "environments.json",
		data: json({
			generatedAt: input.generatedAt.toISOString(),
			...(input.asOf ? { asOf: input.asOf.at } : {}),
			scope: input.scope,
			environments: envEntries,
		}),
	});
	files.push({
		name: "drift-checks.json",
		data: json(
			input.environments.map((e) => ({
				environmentId: e.environmentId,
				capped: e.driftChecksCapped,
				checks: e.driftChecks,
			})),
		),
	});
	files.push({ name: "exceptions.json", data: json(input.exceptions) });
	files.push({
		name: "keys/trusted-keys.json",
		// Built field by field: only the public half and its dates can reach the bundle.
		data: json(
			input.keys.map((k) => ({
				key_id: k.keyId,
				public_key: k.publicKey,
				algorithm: k.algorithm,
				source: k.source,
				...(k.createdAt !== undefined ? { created_at: k.createdAt } : {}),
				...(k.verifiedAt !== undefined ? { verified_at: k.verifiedAt } : {}),
				...(k.active !== undefined ? { active: k.active } : {}),
			})),
		),
	});
	if (input.summaryCsv !== undefined) files.push({ name: "summary.csv", data: enc.encode(input.summaryCsv) });
	if (input.summaryPdf !== undefined) files.push({ name: "summary.pdf", data: input.summaryPdf });
	if (input.checksCsv !== undefined) files.push({ name: "checks.csv", data: enc.encode(input.checksCsv) });
	files.push({ name: "README.txt", data: enc.encode(README) });
	files.push({ name: "SHA256SUMS", data: manifest(files) });

	const day = input.asOf?.day ?? input.generatedAt.toISOString().slice(0, 10);
	const receipts = input.environments.reduce((n, e) => n + e.receipts.length, 0);
	return {
		fileName: `alethia-evidence-${input.scope}-${day}.zip`,
		zip: zipStore(files),
		environments: input.environments.length,
		receipts,
	};
}
