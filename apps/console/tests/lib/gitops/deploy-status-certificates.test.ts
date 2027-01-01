// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A certificate that cannot be issued shows its upstream reason on the service (#10685): cert-manager's
// Ready message and failing challenge on azure/hetzner (the runner's `certificates` readback), and AWS
// Certificate Manager's failure from the deploy's own error on AWS. And the delegation the caller
// checked rides the model unchanged.

import { describe, expect, it } from "vitest";
import {
	acmFailureReason,
	assembleGitopsDeployStatus,
	gitopsStatusReportSchema,
	type GitopsAssemblyInputs,
	type GitopsJobFacts,
} from "@/lib/gitops/deploy-status";
import type { DnsDelegationStatus } from "@/lib/gitops/dns-delegation";

/** A gitops deploy whose snapshot carries `certificates`. */
function deploy(overrides: Partial<GitopsJobFacts> = {}): GitopsJobFacts {
	return {
		status: "SUCCESS",
		errorMessage: null,
		createdAt: new Date("2027-01-01T10:00:00Z"),
		gitops: {
			mode: "gitops",
			services: {
				web: { health: "Healthy", sync: "Synced" },
				api: { health: "Healthy", sync: "Synced" },
			},
			certificates: {
				web: {
					reason: "DoesNotExist",
					message: "Issuing certificate as Secret does not exist",
					challenge: "Waiting for DNS-01 challenge propagation: DNS record not yet propagated",
				},
			},
		},
		addonStatus: null,
		...overrides,
	};
}

const BASE: GitopsAssemblyInputs = {
	appsRepo: "https://github.com/acme/apps",
	argocdUrl: null,
	lastDeployedAt: new Date("2027-01-01T10:00:00Z"),
	deployJob: deploy(),
	driftJob: null,
	designedServices: ["web", "api", "worker"],
	publicServices: ["web", "api"],
	addonRows: [],
};

const ACM_TIMEOUT =
	"tofu apply failed: exit status 1\n\nError: waiting for ACM Certificate (arn:aws:acm:eu-west-1:123456789012:certificate/0b1c) to be issued: timeout while waiting for state to become 'ISSUED' (last state: 'PENDING_VALIDATION', timeout: 1h15m0s)\n\n  with module.acm[0].aws_acm_certificate_validation.cert,";

describe("certificate reasons on the services", () => {
	it("azure/hetzner: cert-manager's message and the failing challenge go on that service only", () => {
		const s = assembleGitopsDeployStatus(BASE);
		expect(s.services.find((r) => r.name === "web")?.certificate).toEqual({
			source: "acme",
			reason:
				"Issuing certificate as Secret does not exist — Waiting for DNS-01 challenge propagation: DNS record not yet propagated",
		});
		expect(s.services.find((r) => r.name === "api")?.certificate).toBeNull();
	});

	it("keeps the snapshot's rule: a failed wiring shows no stale certificate reason", () => {
		const s = assembleGitopsDeployStatus({
			...BASE,
			deployJob: deploy({ status: "FAILED", gitops: { mode: "gitops", failed_step: "apply" } }),
		});
		expect(s.services.every((r) => !r.certificate)).toBe(true);
	});

	it("aws: the ACM failure of a failed deploy goes on every public service, and not on a private one", () => {
		const s = assembleGitopsDeployStatus({
			...BASE,
			deployJob: deploy({
				status: "FAILED",
				errorMessage: ACM_TIMEOUT,
				gitops: null,
			}),
			driftJob: deploy({ gitops: { mode: "gitops", services: {} } }),
		});
		const reason = acmFailureReason(ACM_TIMEOUT);
		expect(s.services.find((r) => r.name === "web")?.certificate).toEqual({ source: "acm", reason });
		expect(s.services.find((r) => r.name === "api")?.certificate).toEqual({ source: "acm", reason });
		expect(s.services.find((r) => r.name === "worker")?.certificate).toBeNull();
	});

	it("a successful deploy's error text is never read as a certificate failure", () => {
		const s = assembleGitopsDeployStatus({
			...BASE,
			deployJob: deploy({ errorMessage: ACM_TIMEOUT, gitops: { mode: "gitops", services: {} } }),
		});
		expect(s.services.every((r) => !r.certificate)).toBe(true);
	});
});

describe("acmFailureReason", () => {
	it("returns the provider's diagnostic line", () => {
		expect(acmFailureReason(ACM_TIMEOUT)).toBe(
			"Error: waiting for ACM Certificate (arn:aws:acm:eu-west-1:123456789012:certificate/0b1c) to be issued: timeout while waiting for state to become 'ISSUED' (last state: 'PENDING_VALIDATION', timeout: 1h15m0s)",
		);
	});

	it("reads the line out of a JSON diagnostic too", () => {
		const json = '{"@level":"error","@message":"Error: requesting ACM Certificate (shop.example.com): LimitExceededException: quota","diagnostic":{}}';
		expect(acmFailureReason(json)).toBe("Error: requesting ACM Certificate (shop.example.com): LimitExceededException: quota");
	});

	it("is null for any other failure", () => {
		expect(acmFailureReason("tofu apply failed: InsufficientInstanceCapacity")).toBeNull();
		expect(acmFailureReason(null)).toBeNull();
	});
});

describe("the wire shape", () => {
	it("parses the runner's certificates map and ignores its absence", () => {
		const parsed = gitopsStatusReportSchema.parse({
			mode: "gitops",
			certificates: { web: { reason: "Failed", message: "m", challenge: "c" } },
		});
		expect(parsed.certificates?.web).toEqual({ reason: "Failed", message: "m", challenge: "c" });
		expect(gitopsStatusReportSchema.parse({ mode: "gitops" }).certificates).toBeUndefined();
	});
});

describe("delegation", () => {
	it("carries the checked delegation through, and null when none was checked", () => {
		const delegation: DnsDelegationStatus = {
			domain: "shop.example.com",
			state: "not_delegated",
			zoneNameServers: ["a.ns.example"],
			registrarNameServers: [],
			checkedAt: "2027-01-01T12:00:00.000Z",
		};
		expect(assembleGitopsDeployStatus({ ...BASE, delegation }).delegation).toEqual(delegation);
		expect(assembleGitopsDeployStatus(BASE).delegation).toBeNull();
	});
});
