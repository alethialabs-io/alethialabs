// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GCP connector permission preflight and script/OpenTofu parity. The drift it closes was real: the
// Cloud Shell script granted neither roles/cloudkms.admin nor serviceusage.services.get, both of which
// the OpenTofu module granted, so a script-made connection 403'd at the GKE Secrets-encryption key ring
// every new cluster creates — after the plan had passed. Parity is read back out of each artifact here,
// not trusted from the generator that wrote it (scripts/connector-permissions/gcp.mjs).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	GCP_CONNECTOR_PERMISSIONS_VERSION,
	GCP_CONNECTOR_REQUIRED_PERMISSIONS,
	GCP_CONNECTOR_VERSION_MARKER,
} from "@/lib/cloud-providers/generated/gcp-connector-permissions";
import { connectorPermissionRefusal } from "@/lib/cloud-providers/permissions/evaluate";
import {
	type GcpIamPort,
	checkGcpConnectorPermissions,
	serviceAccountFromImpersonationUrl,
	versionFromDescription,
} from "@/lib/cloud-providers/permissions/gcp";

const repo = (...p: string[]) => resolve(__dirname, "../../../../..", ...p);

const script = readFileSync(repo("infra/connector/gcp/alethia-gcp-setup.sh"), "utf8");
const tofu = readFileSync(repo("infra/connector/gcp/main.tf"), "utf8");

interface CustomRole {
	key: string;
	id: string;
	title: string;
	grantee: string;
	permissions: string[];
}
interface Source {
	version: number;
	versionMarker: string;
	apis: string[];
	predefinedRoles: { role: string; probe: string[] }[];
	customRoles: CustomRole[];
}

/** Narrows the parsed source to what these assertions read. */
function isSource(v: unknown): v is Source {
	return typeof v === "object" && v !== null && "customRoles" in v && "predefinedRoles" in v;
}
const parsed: unknown = JSON.parse(readFileSync(repo("infra/connector/gcp/permissions.json"), "utf8"));
if (!isSource(parsed)) throw new Error("gcp permissions.json lost its shape");
const SOURCE = parsed;

const PROJECT = "acme-prod";
const SA = "alethia-provisioner@acme-prod.iam.gserviceaccount.com";

/** A fake GCP answering from fixed data. */
function fakePort(over: Partial<GcpIamPort> = {}): GcpIamPort {
	return {
		serviceAccountDescription: vi.fn(async () => null),
		grantedPermissions: vi.fn(async () => []),
		...over,
	};
}

/** Every permission a pre-v1 SCRIPT-made service account held of the required set. */
function scriptMadeGrants(): string[] {
	const dropped = new Set([
		"cloudkms.keyRings.create",
		"cloudkms.cryptoKeys.create",
		"cloudkms.cryptoKeys.setIamPolicy",
		"serviceusage.services.get",
	]);
	return GCP_CONNECTOR_REQUIRED_PERMISSIONS.filter((p) => !dropped.has(p));
}

describe("GCP preflight helpers", () => {
	it("reads the provisioner email out of a WIF impersonation URL", () => {
		expect(
			serviceAccountFromImpersonationUrl(
				`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SA}:generateAccessToken`,
			),
		).toBe(SA);
		expect(serviceAccountFromImpersonationUrl(undefined)).toBeNull();
		expect(serviceAccountFromImpersonationUrl("https://example.com/other")).toBeNull();
	});

	it("reads the version out of a service account description", () => {
		const m = GCP_CONNECTOR_VERSION_MARKER;
		expect(versionFromDescription(`Used by Alethia (${m}=3)`, m)).toBe(3);
		expect(versionFromDescription("Used by Alethia to provision GKE clusters", m)).toBeNull();
		expect(versionFromDescription(`(${m}=x)`, m)).toBeNull();
		expect(versionFromDescription(null, m)).toBeNull();
	});
});

describe("checkGcpConnectorPermissions", () => {
	it("stops at a current version in the description: no permission test", async () => {
		const port = fakePort({
			serviceAccountDescription: vi.fn(
				async () => `Used by Alethia (${GCP_CONNECTOR_VERSION_MARKER}=${GCP_CONNECTOR_PERMISSIONS_VERSION})`,
			),
		});
		const v = await checkGcpConnectorPermissions(PROJECT, SA, port);
		expect(v).toMatchObject({ status: "current", evidence: "tag" });
		expect(port.grantedPermissions).not.toHaveBeenCalled();
	});

	it("lists what a pre-versioning, script-made service account lacks — the KMS grant first among them", async () => {
		const port = fakePort({
			serviceAccountDescription: vi.fn(async () => "Used by Alethia to provision GKE clusters"),
			grantedPermissions: vi.fn(async () => scriptMadeGrants()),
		});
		const v = await checkGcpConnectorPermissions(PROJECT, SA, port);
		expect(port.grantedPermissions).toHaveBeenCalledWith(PROJECT, GCP_CONNECTOR_REQUIRED_PERMISSIONS);
		expect(v).toMatchObject({
			status: "stale",
			evidence: "simulate",
			roleVersion: null,
			missing: [
				"cloudkms.cryptoKeys.create",
				"cloudkms.cryptoKeys.setIamPolicy",
				"cloudkms.keyRings.create",
				"serviceusage.services.get",
			],
		});
		const msg = connectorPermissionRefusal(v, { cloud: "GCP", principal: SA, noun: "service account" });
		expect(msg).toContain(`The GCP connection's service account (${SA}) is missing 4 permissions`);
		expect(msg).toContain("Re-run the setup command shown under Connectors → GCP");
	});

	it("answers unknown — never a refusal — when GCP cannot be read", async () => {
		const port = fakePort({
			serviceAccountDescription: vi.fn(async () => {
				throw new Error("HTTP 403");
			}),
			grantedPermissions: vi.fn(async () => {
				throw new Error("HTTP 400");
			}),
		});
		const v = await checkGcpConnectorPermissions(PROJECT, SA, port);
		expect(v.status).toBe("unknown");
		expect(connectorPermissionRefusal(v, { cloud: "GCP", principal: SA })).toBeNull();
	});
});

describe("GCP connector permission set parity", () => {
	it("the script upserts every custom role with exactly its permissions", () => {
		for (const r of SOURCE.customRoles) {
			const m = script.match(new RegExp(`upsert_role ${r.id} "[^"]*" \\\\\\n  "([^"]*)"`));
			expect(m?.[1]?.split(",")).toEqual(r.permissions);
		}
	});

	it("the module declares every custom role with exactly its permissions", () => {
		for (const r of SOURCE.customRoles) {
			const m = tofu.match(
				new RegExp(`resource "google_project_iam_custom_role" "${r.key}" \\{[\\s\\S]*?role_id\\s+= "${r.id}"[\\s\\S]*?permissions = \\[([\\s\\S]*?)\\]`),
			);
			const perms = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
			expect(perms).toEqual(r.permissions);
		}
	});

	it("both bind the same roles to the provisioner — cloudkms.admin included", () => {
		const predefined = SOURCE.predefinedRoles.map((r) => r.role);
		const custom = SOURCE.customRoles.filter((r) => r.grantee === "provisioner").map((r) => r.id);
		const scriptRoles = [...(script.match(/PROVISIONER_ROLES=\(\n([\s\S]*?)\n\)/)?.[1] ?? "").matchAll(/^\s+"?([^"\s]+)"?$/gm)].map(
			(x) => x[1],
		);
		expect(scriptRoles).toEqual([
			...predefined,
			...custom.map((id) => `projects/\${PROJECT_ID}/roles/${id}`),
		]);
		expect(scriptRoles).toContain("roles/cloudkms.admin");
		expect(script).toMatch(/for ROLE in "\$\{PROVISIONER_ROLES\[@\]\}"; do/);

		const block = tofu.split('resource "google_project_iam_member" "alethia_provisioner" {')[1]?.split("])")[0] ?? "";
		expect([...block.matchAll(/"(roles\/[^"]+)"/g)].map((x) => x[1])).toEqual(predefined);
		const customBlock =
			tofu.split('resource "google_project_iam_member" "alethia_provisioner_custom" {')[1]?.split("])")[0] ?? "";
		expect([...customBlock.matchAll(/roles\/(\w+)"/g)].map((x) => x[1])).toEqual(custom);
	});

	it("both enable the same APIs up front", () => {
		const scriptApis = [...(script.match(/gcloud services enable \\\n([\s\S]*?googleapis\.com)\n/)?.[1] ?? "").matchAll(/([a-z]+\.googleapis\.com)/g)].map(
			(x) => x[1],
		);
		expect(scriptApis).toEqual(SOURCE.apis);
		const block = tofu.split('resource "google_project_service" "apis" {')[1]?.split("])")[0] ?? "";
		expect([...block.matchAll(/"([a-z]+\.googleapis\.com)"/g)].map((x) => x[1])).toEqual(SOURCE.apis);
	});

	it("both stamp the version in the provisioner's description, and a re-run re-stamps it", () => {
		const v = SOURCE.version;
		expect(GCP_CONNECTOR_PERMISSIONS_VERSION).toBe(v);
		expect(GCP_CONNECTOR_VERSION_MARKER).toBe(SOURCE.versionMarker);
		expect(script).toContain(`CONNECTOR_PERMISSIONS_VERSION="${v}"`);
		expect(script).toContain('(${CONNECTOR_VERSION_MARKER}=${CONNECTOR_PERMISSIONS_VERSION})"');
		expect(script).toMatch(/gcloud iam service-accounts update "\$\{SA_EMAIL\}" --description="\$\{SA_DESCRIPTION\}"/);
		expect(tofu).toContain(`connector_permissions_version = "${v}"`);
		expect(tofu).toContain("(${local.connector_version_marker}=${local.connector_permissions_version})");
	});

	it("the console checks every probe and every provisioner custom permission", () => {
		const expected = new Set<string>();
		for (const r of SOURCE.predefinedRoles) for (const p of r.probe) expected.add(p);
		for (const r of SOURCE.customRoles) if (r.grantee === "provisioner") for (const p of r.permissions) expected.add(p);
		expect([...GCP_CONNECTOR_REQUIRED_PERMISSIONS]).toEqual([...expected].sort());
		// external-dns's project-wide zone list is never the provisioner's.
		expect(GCP_CONNECTOR_REQUIRED_PERMISSIONS).not.toContain("dns.managedZones.list");
	});
});
