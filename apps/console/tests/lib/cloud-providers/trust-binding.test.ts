// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The connect-time trust check: after the organization's own sign-in succeeds, the console signs in
// once more with a subject that belongs to NO organization and requires the cloud to refuse it. A
// cloud that accepts that subject has a trust that is not bound to this organization, and the
// connection is refused. These tests drive each cloud's session layer with a stand-in that accepts
// or refuses by subject, the way the cloud's own trust evaluation would.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG_ID = "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
const ORG_SUBJECT = `alethia:connector:org:${ORG_ID}`;

const h = vi.hoisted(() => ({
	checkable: true,
	/** The subjects the stand-in cloud trust accepts; `"*"` accepts any. */
	trusted: new Set<string>(),
	seen: [] as string[],
}));

/** What a cloud trust does with an assertion carrying `subject`. */
function signIn(subject: string): void {
	h.seen.push(subject);
	if (!h.trusted.has("*") && !h.trusted.has(subject)) throw new Error("AccessDenied: sub not trusted");
}

vi.mock("@/lib/oidc/assertion-source", () => ({
	subjectBindingCheckable: () => h.checkable,
}));
vi.mock("@/lib/cloud-providers/session/aws", () => ({
	assumeAwsRole: async (_identity: unknown, opts: { subject: string }) => {
		signIn(opts.subject);
		return {};
	},
}));
vi.mock("@/lib/cloud-providers/session/alibaba", () => ({
	assumeAlibabaRole: async (_identity: unknown, opts: { subject: string }) => {
		signIn(opts.subject);
		return {};
	},
}));
vi.mock("@/lib/cloud-providers/session/azure", () => ({
	assumeAzureIdentity: (_tenant: string, _client: string, subject: string) => ({
		getToken: async () => {
			signIn(subject);
			return { token: "arm" };
		},
	}),
}));
vi.mock("@/lib/cloud-providers/session/gcp", () => ({
	externalAccountClientFromWif: (_wif: unknown, subject: string) => ({
		getAccessToken: async () => {
			signIn(subject);
			return { token: "gcp" };
		},
	}),
}));

import {
	checkTrustBinding,
	type TrustBindingIdentity,
	unrelatedConnectorSubject,
} from "@/lib/cloud-providers/trust-binding";

const IDENTITIES: Record<"aws" | "alibaba" | "azure" | "gcp", TrustBindingIdentity> = {
	aws: { provider: "aws", org_id: ORG_ID, credentials: { role_arn: "arn:aws:iam::123456789012:role/R" } },
	alibaba: {
		provider: "alibaba",
		org_id: ORG_ID,
		credentials: { role_arn: "acs:ram::1:role/R", oidc_provider_arn: "acs:ram::1:oidc-provider/alethia" },
	},
	azure: { provider: "azure", org_id: ORG_ID, credentials: { tenant_id: "t", client_id: "c" } },
	gcp: {
		provider: "gcp",
		org_id: ORG_ID,
		credentials: {
			wif_config: {
				type: "external_account",
				audience: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/o",
				subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
			},
		},
	},
};

beforeEach(() => {
	h.checkable = true;
	h.trusted = new Set();
	h.seen = [];
});

describe("checkTrustBinding", () => {
	it.each(Object.keys(IDENTITIES))(
		"%s: a trust that names only this organization refuses the unrelated subject → bound",
		async (cloud) => {
			h.trusted = new Set([ORG_SUBJECT]);
			const verdict = await checkTrustBinding(IDENTITIES[cloud as keyof typeof IDENTITIES]);
			expect(verdict).toEqual({ kind: "bound" });
			// The probe really used a subject other than the organization's own.
			expect(h.seen).toHaveLength(1);
			expect(h.seen[0]).not.toBe(ORG_SUBJECT);
			expect(h.seen[0]).toMatch(/^alethia:connector:org:[0-9a-f-]{36}$/);
		},
	);

	it.each(Object.keys(IDENTITIES))(
		"%s: a trust that accepts any subject → unbound (the connection is refused)",
		async (cloud) => {
			h.trusted = new Set(["*"]);
			const verdict = await checkTrustBinding(IDENTITIES[cloud as keyof typeof IDENTITIES]);
			expect(verdict).toEqual({ kind: "unbound" });
		},
	);

	it("a trust written for ANOTHER organization accepts that organization's subject, and is caught by it", async () => {
		const other = unrelatedConnectorSubject();
		h.trusted = new Set([other]);
		expect(await checkTrustBinding(IDENTITIES.aws, other)).toEqual({ kind: "unbound" });
	});

	it("is not applicable under an assertion source with one fixed subject", async () => {
		h.checkable = false;
		h.trusted = new Set(["*"]);
		expect(await checkTrustBinding(IDENTITIES.aws)).toEqual({ kind: "not-applicable" });
		expect(h.seen).toHaveLength(0);
	});

	it("is not applicable to a cloud that does not federate", async () => {
		const verdict = await checkTrustBinding({ provider: "hetzner", org_id: ORG_ID, credentials: {} });
		expect(verdict).toEqual({ kind: "not-applicable" });
	});

	it("draws a fresh unrelated subject each time", () => {
		expect(unrelatedConnectorSubject()).not.toBe(unrelatedConnectorSubject());
		expect(unrelatedConnectorSubject()).not.toBe(ORG_SUBJECT);
	});
});
