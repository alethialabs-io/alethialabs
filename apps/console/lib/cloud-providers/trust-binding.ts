// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connect-time check that a keyless connection's cloud trust is bound to THIS organization.
//
// The health probe already signs in with the organization's connector subject
// (`alethia:connector:org:<id>`), so a success proves the trust ACCEPTS this organization. That is
// not the same as proving it accepts ONLY this organization: a trust with no subject condition, or a
// wildcard one (`StringLike "*"`, a WIF provider with no attribute condition bound pool-wide), would
// pass that probe too. So before a connection is accepted, the console signs in a second time with a
// subject that belongs to no organization — a fresh random id — and requires the cloud to REFUSE it.
//
// This is the same negative test AWS recommends for `sts:AssumeRoleWithWebIdentity` trusts and that
// GitHub's and HashiCorp's OIDC guides ask of every subject condition: the positive sign-in proves
// the trust is reachable, the refused one proves it is scoped.
//
// It runs only when a connection is saved or re-verified (never on the periodic sweep), costs one
// extra token exchange, and is skipped where the assertion source can mint only one subject (the CI
// E2E broker). A probe that fails for any reason — refusal, network, timeout — counts as refused:
// the organization-scoped sign-in has already succeeded, and this check exists to catch a trust
// that is too WIDE, which a failure cannot indicate.

import { randomUUID } from "node:crypto";
import { connectorWorkloadSubject } from "@repo/workload-identity";
import type { CloudIdentity } from "@/lib/db/schema";
import { subjectBindingCheckable } from "@/lib/oidc/assertion-source";
import { assumeAlibabaRole } from "./session/alibaba";
import { assumeAwsRole } from "./session/aws";
import { assumeAzureIdentity } from "./session/azure";
import { externalAccountClientFromWif } from "./session/gcp";

/** The user-facing reason a connection whose trust is not bound to its organization is refused. */
export const TRUST_NOT_BOUND_ERROR =
	"This connection's trust accepts sign-ins for other Alethia organizations, not only this one. Re-run the setup command shown in the connect sheet — it pins the trust to this organization — then connect again.";

/** The identity fields the check reads. */
export type TrustBindingIdentity = Pick<CloudIdentity, "provider" | "credentials" | "org_id">;

/** What the check concluded. */
export type TrustBindingVerdict =
	/** The cloud refused a subject that is not this organization's. */
	| { kind: "bound" }
	/** The cloud ACCEPTED a subject that is not this organization's — refuse the connection. */
	| { kind: "unbound" }
	/** Nothing to check: not a federated cloud, or an assertion source with one fixed subject. */
	| { kind: "not-applicable" };

/** A subject that names no organization: a fresh random id under the connector prefix. */
export function unrelatedConnectorSubject(): string {
	return connectorWorkloadSubject(randomUUID());
}

/** Whether `run` completed, i.e. the cloud issued a credential for the probe subject. */
async function accepted(run: () => Promise<unknown>): Promise<boolean> {
	try {
		await run();
		return true;
	} catch {
		return false;
	}
}

/**
 * Signs in once with a subject that is not this organization's and reports whether the cloud took
 * it. Never throws.
 */
export async function checkTrustBinding(
	identity: TrustBindingIdentity,
	probeSubject: string = unrelatedConnectorSubject(),
): Promise<TrustBindingVerdict> {
	if (!subjectBindingCheckable()) return { kind: "not-applicable" };
	const c = identity.credentials;
	let tookForeignSubject: boolean;
	switch (identity.provider) {
		case "aws":
			tookForeignSubject = await accepted(() =>
				assumeAwsRole(identity, { purpose: "trust-check", subject: probeSubject }),
			);
			break;
		case "alibaba":
			tookForeignSubject = await accepted(() =>
				assumeAlibabaRole(identity, { purpose: "trust-check", subject: probeSubject }),
			);
			break;
		case "gcp": {
			const wif = c.wif_config;
			if (!wif) return { kind: "not-applicable" };
			tookForeignSubject = await accepted(async () => {
				const client = externalAccountClientFromWif(wif, probeSubject);
				if (!client) throw new Error("no client");
				const token = await client.getAccessToken();
				if (!token.token) throw new Error("no token");
			});
			break;
		}
		case "azure": {
			const tenantId = c.tenant_id;
			const clientId = c.client_id;
			if (!tenantId || !clientId) return { kind: "not-applicable" };
			tookForeignSubject = await accepted(async () => {
				const token = await assumeAzureIdentity(tenantId, clientId, probeSubject).getToken(
					"https://management.azure.com/.default",
				);
				if (!token?.token) throw new Error("no token");
			});
			break;
		}
		default:
			return { kind: "not-applicable" };
	}
	return tookForeignSubject ? { kind: "unbound" } : { kind: "bound" };
}
