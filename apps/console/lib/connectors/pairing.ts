// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector auto-pairing: the WIRE half, shared by the console's server and the connect sheet.
//
// A keyless setup script (infra/connector/<cloud>/alethia-<cloud>-setup.sh) ends by printing the
// PUBLIC ids it created — a role ARN, a tenant and client id, a project number. Without pairing the
// person copies them back into the connect sheet. With it, the sheet puts a one-time pairing code in
// the command it shows (`--pair <code>`), the script POSTs the ids with that code to
// `POST /api/connectors/pair`, and the open sheet hears about it on the console's change stream and
// fills the fields. The person still presses Connect: the preflight runs as before, and the sheet
// names the account the ids belong to, so a code that reached someone else cannot connect THEIR
// account without the owner seeing which account it is.
//
// The shape follows the RFC 8628 device flow and `stripe login`: a short-lived, single-use secret,
// minted by the signed-in side and redeemed by the unauthenticated side, which may only ever deliver
// data that the signed-in side then confirms. Unlike a device flow, redeeming it grants NOTHING — no
// token, no session. The worst a stolen code does is offer the owner someone else's public ids.
//
// Isomorphic on purpose: no "server-only", no Node imports. The server half (minting, hashing,
// storing) is lib/connectors/pairing-server.ts.

import { z } from "zod";
import { AZURE_GUID_REGEX, azureResourceGroupProblem } from "@/lib/cloud-providers/azure-ids";
import { GCP_PROJECT_ID_REGEX } from "@/lib/cloud-providers/gcp-wif";
import type { ConnectorPairingValues } from "@/types/jsonb.types";

/** The clouds whose setup script can pair: the four keyless clouds with a script. */
export const PAIRING_CLOUDS = ["aws", "azure", "gcp", "alibaba"] as const;

/** One cloud of {@link PAIRING_CLOUDS}. */
export type PairingCloud = (typeof PAIRING_CLOUDS)[number];

/**
 * How long a minted code may be redeemed. Long enough for a first Cloud Shell start (a minute or
 * two) and the slowest setup (Azure's role propagation waits, ~5 minutes); short enough that a code
 * left in a shell history is dead by the time anyone reads it.
 */
export const PAIRING_TTL_MS = 15 * 60_000;

/** The prefix every pairing code starts with, so a scanner (or a person) can tell what it is. */
export const PAIRING_CODE_PREFIX = "alethia_pair_";

/**
 * A pairing code: the prefix and 32 base64url characters — 24 random bytes, 192 bits. Every
 * character is safe in a shell word unquoted, so the command needs no quoting around it.
 */
const PAIRING_CODE_PATTERN = /^alethia_pair_[A-Za-z0-9_-]{32}$/;

/** Whether `value` is shaped like a pairing code. Shape only: says nothing about whether it is live. */
export function isPairingCodeShape(value: unknown): value is string {
	return typeof value === "string" && PAIRING_CODE_PATTERN.test(value);
}

/** An IAM role ARN — the same shape the AWS connect form accepts. */
const AWS_ROLE_ARN = /^arn:aws:iam::\d{12}:role\/[\w+=,.@-]{1,64}$/;

/** A RAM role ARN — the same shape the Alibaba connect form accepts. */
const ALIBABA_ROLE_ARN = /^acs:ram::\d{1,20}:role\/[\w+=,.@-]{1,64}$/;

/** A GCP project number: digits only. */
const GCP_PROJECT_NUMBER = /^\d{1,20}$/;

/** An Azure GUID field. */
const azureGuid = z.string().trim().regex(AZURE_GUID_REGEX);

/**
 * What a script may deliver, per cloud: exactly the ids its connect form collects, each checked
 * against the form's own shape. `.strict()` refuses any other key, so the endpoint can never be used
 * to park arbitrary data in a row the console later renders.
 */
export const pairingValuesSchema = z.discriminatedUnion("cloud", [
	z.object({ cloud: z.literal("aws"), roleArn: z.string().trim().regex(AWS_ROLE_ARN) }).strict(),
	z
		.object({
			cloud: z.literal("azure"),
			subscriptionId: azureGuid,
			tenantId: azureGuid,
			clientId: azureGuid,
			resourceGroup: z
				.string()
				.trim()
				.max(90)
				.optional()
				.refine((v) => azureResourceGroupProblem(v ?? "") === null),
		})
		.strict(),
	z
		.object({
			cloud: z.literal("gcp"),
			projectId: z.string().trim().regex(GCP_PROJECT_ID_REGEX),
			projectNumber: z.string().trim().regex(GCP_PROJECT_NUMBER),
		})
		.strict(),
	z.object({ cloud: z.literal("alibaba"), roleArn: z.string().trim().regex(ALIBABA_ROLE_ARN) }).strict(),
]);

/** The ids one script delivered, tagged with its cloud (the stored JSONB shape). */
export type PairingValues = ConnectorPairingValues;

/**
 * Compile-time lock: what the schema parses IS the stored shape. A field added to one and not the
 * other fails to type-check here rather than drifting silently.
 */
export function asPairingValues(parsed: z.output<typeof pairingValuesSchema>): PairingValues {
	return parsed;
}

/** A canonical lowercase uuid. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The body a script POSTs. `org` is the organization id the script was given with `--org` (public);
 * the code must have been minted in that org, so a code copied into another org's command is refused
 * like any other bad code. The cloud is inside `values`.
 */
export const pairingSubmissionSchema = z
	.object({
		code: z.string().regex(PAIRING_CODE_PATTERN),
		org: z.string().trim().toLowerCase().regex(UUID),
		values: pairingValuesSchema,
	})
	.strict();

/** A parsed submission. */
export type PairingSubmission = z.output<typeof pairingSubmissionSchema>;

/** Where a pairing stands, as the sheet reads it. */
type PairingStatus = "waiting" | "received" | "expired";

/** The sheet's read of one pairing (`connectors.pairing`). `values` only once it is `received`. */
export interface PairingRead {
	pairingId: string;
	cloud: PairingCloud;
	status: PairingStatus;
	expiresAt: string;
	values: PairingValues | null;
}

/** What minting returns to the sheet: the handle it reads by, and the code it shows ONCE. */
export interface MintedPairing {
	pairingId: string;
	code: string;
	expiresAt: string;
}

/**
 * The account the delivered ids belong to, as a person reads it — the thing they must recognise
 * before pressing Connect. AWS and Alibaba: the account number in the role ARN. Azure: the
 * subscription (and the resource group when scoped). GCP: the project.
 */
export function pairingAccountLabel(values: PairingValues): string {
	switch (values.cloud) {
		case "aws":
			return `AWS account ${values.roleArn.split(":")[4] ?? ""}`;
		case "alibaba":
			return `Alibaba Cloud account ${values.roleArn.split(":")[3] ?? ""}`;
		case "azure":
			return values.resourceGroup
				? `Azure subscription ${values.subscriptionId}, resource group ${values.resourceGroup}`
				: `Azure subscription ${values.subscriptionId}`;
		case "gcp":
			return `GCP project ${values.projectId} (${values.projectNumber})`;
	}
}

/**
 * The `--pair <code>` arguments a setup command carries, or none. A code that is not shaped like one
 * never reaches a command a person copies.
 */
export function pairArgs(code: string | null | undefined): string[] {
	return isPairingCodeShape(code) ? ["--pair", code] : [];
}
