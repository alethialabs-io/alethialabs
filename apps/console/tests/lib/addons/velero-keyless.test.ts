// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10668 — Velero is keyless. Its bucket is reached through each cloud's workload identity and the
// chart's credentials Secret is off; Hetzner Object Storage, which has no workload identity, is the
// ONE named exception, and its key pair is the only stored key Velero takes.
//
// These tests read the RENDERED VALUES, because that is where a static credential would show: a
// Velero with a mounted credentials file reports Healthy exactly like a keyless one.

import { describe, expect, it } from "vitest";
import {
	getAddOn,
	isHetznerS3Endpoint,
	resolveAddOnInstall,
	VELERO_ADDON_SA,
	VELERO_HETZNER_KEY_FIELDS,
	VELERO_RETIRED_CREDENTIALS_KEY,
} from "@/lib/addons/catalog";

const velero = getAddOn("velero");
if (!velero) throw new Error("the velero catalog entry is missing");

/** Resolves velero for one stored configuration; null when the catalog refuses it. */
function resolve(values: Record<string, unknown>) {
	return resolveAddOnInstall({ addon_id: "velero", mode: "managed", values });
}

/** Resolves velero and returns its values, failing the test when the configuration is refused. */
function valuesOf(values: Record<string, unknown>): Record<string, unknown> {
	const spec = resolve(values);
	if (!spec) throw new Error(`velero did not resolve: ${JSON.stringify(values)}`);
	return spec.values;
}

/** The single backup location's config, read off rendered values. */
function locationConfig(values: Record<string, unknown>): unknown {
	return JSON.parse(JSON.stringify(values)).configuration.backupStorageLocation[0]?.config;
}

const IDENTITY = {
	aws: "arn:aws:iam::000000000000:role/velero",
	gcp: "velero@example-project.iam.gserviceaccount.com",
	azure: "00000000-0000-0000-0000-000000000000",
};

describe("no static credentials field", () => {
	it("offers no free-form credentials file, and the retired key is not a field", () => {
		const keys = velero.fields.map((f) => f.key);
		expect(keys).not.toContain(VELERO_RETIRED_CREDENTIALS_KEY);
		const secretKeys = velero.fields.filter((f) => f.type === "secret").map((f) => f.key);
		expect(secretKeys).toEqual([...VELERO_HETZNER_KEY_FIELDS]);
	});

	it("labels every secret field as the Hetzner exception", () => {
		for (const f of velero.fields.filter((x) => x.type === "secret")) {
			expect(f.label).toMatch(/Hetzner/);
			expect(f.label).toMatch(/exception/);
			expect(f.help ?? "").toMatch(/ONLY the backup bucket|scoped to the backup bucket/);
		}
	});

	it("never builds or mounts the chart's credentials Secret, at defaults or configured", () => {
		for (const config of [
			{},
			{ provider: "aws", bucket: "b", region: "eu-central-1", workloadIdentity: IDENTITY.aws },
			{ provider: "gcp", bucket: "b", workloadIdentity: IDENTITY.gcp },
			{ provider: "azure", bucket: "b", workloadIdentity: IDENTITY.azure, azureStorageAccount: "acct" },
		]) {
			const v = valuesOf(config);
			expect(v.credentials).toEqual({ useSecret: false });
			expect(JSON.stringify(v)).not.toMatch(/secretContents|existingSecret/);
		}
	});
});

describe("keyless per cloud", () => {
	it("aws: IRSA role on the pinned ServiceAccount, region in the location", () => {
		const v = valuesOf({ provider: "aws", bucket: "b", region: "eu-central-1", workloadIdentity: IDENTITY.aws });
		expect(v.serviceAccount).toEqual({
			server: { name: VELERO_ADDON_SA, annotations: { "eks.amazonaws.com/role-arn": IDENTITY.aws } },
		});
		expect(locationConfig(v)).toEqual({ region: "eu-central-1" });
	});

	it("gcp: GKE Workload Identity annotation AND serviceAccount in the location; no region key", () => {
		const v = valuesOf({ provider: "gcp", bucket: "b", region: "europe-west3", workloadIdentity: IDENTITY.gcp });
		expect(v.serviceAccount).toEqual({
			server: { name: VELERO_ADDON_SA, annotations: { "iam.gke.io/gcp-service-account": IDENTITY.gcp } },
		});
		expect(locationConfig(v)).toEqual({ serviceAccount: IDENTITY.gcp });
		// gcp's snapshotter rejects a region key.
		expect(JSON.stringify(JSON.parse(JSON.stringify(v)).configuration.volumeSnapshotLocation)).not.toContain(
			"region",
		);
	});

	it("azure: client-id annotation, the workload-identity pod label, useAAD and the storage account", () => {
		const v = valuesOf({
			provider: "azure",
			bucket: "velero",
			region: "westeurope",
			workloadIdentity: IDENTITY.azure,
			azureStorageAccount: "backupsacct",
		});
		expect(v.serviceAccount).toEqual({
			server: { name: VELERO_ADDON_SA, annotations: { "azure.workload.identity/client-id": IDENTITY.azure } },
		});
		expect(v.podLabels).toEqual({ "azure.workload.identity/use": "true" });
		expect(locationConfig(v)).toEqual({ storageAccount: "backupsacct", useAAD: "true" });
		// No keyless snapshot path on azure yet — no location that would fail every backup.
		expect(v.snapshotsEnabled).toBe(false);
	});

	it.each(["aws", "gcp", "azure"])("%s: a bucket without an identity is refused", (provider) => {
		const parsed = velero.configSchema.safeParse({ provider, bucket: "b", azureStorageAccount: "acct" });
		expect(parsed.success).toBe(false);
		expect(resolve({ provider, bucket: "b", azureStorageAccount: "acct" })).toBeNull();
	});

	it("azure: a bucket without a storage account is refused", () => {
		const parsed = velero.configSchema.safeParse({ provider: "azure", bucket: "b", workloadIdentity: IDENTITY.azure });
		expect(parsed.success).toBe(false);
	});

	it("an unconfigured velero (no bucket) still installs, with no identity and no location", () => {
		const v = valuesOf({});
		expect(v.serviceAccount).toEqual({ server: { name: VELERO_ADDON_SA } });
		expect(JSON.parse(JSON.stringify(v)).configuration.backupStorageLocation).toEqual([]);
	});
});

describe("the Hetzner exception", () => {
	const hetzner = {
		provider: "aws",
		bucket: "b",
		region: "fsn1",
		s3Url: "https://fsn1.your-objectstorage.com",
		AWS_ACCESS_KEY_ID: "stored",
		AWS_SECRET_ACCESS_KEY: "stored",
	};

	it("needs no identity and wires the key pair through the add-on's own Secret", () => {
		const spec = resolve(hetzner);
		expect(spec?.secretRef?.keys).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
		expect(spec?.values.credentials).toEqual({ useSecret: false, extraSecretRef: "alethia-addon-velero" });
		expect(spec?.values.serviceAccount).toEqual({ server: { name: VELERO_ADDON_SA } });
		expect(locationConfig(spec?.values ?? {})).toEqual({
			region: "fsn1",
			s3Url: "https://fsn1.your-objectstorage.com",
		});
	});

	it("does not wire half a key pair", () => {
		const { AWS_SECRET_ACCESS_KEY: _dropped, ...half } = hetzner;
		expect(resolve(half)?.values.credentials).toEqual({ useSecret: false });
	});

	it("does not wire a key pair stored against AWS S3 itself", () => {
		const { s3Url: _dropped, ...onAws } = hetzner;
		const v = valuesOf({ ...onAws, workloadIdentity: IDENTITY.aws });
		expect(v.credentials).toEqual({ useSecret: false });
	});

	it.each([
		"https://oss-eu-central-1.aliyuncs.com",
		"https://minio.internal:9000",
		"https://fsn1.your-objectstorage.com.attacker.example",
		"http://fsn1.your-objectstorage.com",
	])("refuses any other endpoint: %s", (s3Url) => {
		expect(isHetznerS3Endpoint(s3Url)).toBe(false);
		expect(velero.configSchema.safeParse({ provider: "aws", bucket: "b", s3Url }).success).toBe(false);
	});

	it("accepts each Hetzner location's endpoint", () => {
		for (const loc of ["fsn1", "nbg1", "hel1"]) {
			expect(isHetznerS3Endpoint(`https://${loc}.your-objectstorage.com`)).toBe(true);
		}
	});
});

describe("a configuration stored with the retired static field", () => {
	it("never resolves, fetches or seeds the retired key — keyless when otherwise valid", () => {
		const spec = resolve({
			provider: "aws",
			bucket: "b",
			region: "eu-central-1",
			workloadIdentity: IDENTITY.aws,
			[VELERO_RETIRED_CREDENTIALS_KEY]: "[default]\naws_access_key_id=LEGACY",
		});
		expect(spec?.secretRef).toBeUndefined();
		expect(JSON.stringify(spec)).not.toContain("LEGACY");
		expect(spec?.values.credentials).toEqual({ useSecret: false });
	});

	it("is refused when it relied on that key for a bucket and names no identity", () => {
		expect(
			resolve({
				provider: "aws",
				bucket: "b",
				[VELERO_RETIRED_CREDENTIALS_KEY]: "[default]\naws_access_key_id=LEGACY",
			}),
		).toBeNull();
	});
});
