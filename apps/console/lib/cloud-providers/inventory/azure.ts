// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Azure inventory — virtual networks + their subnets via ARM, authenticating AS the customer's
// user-assigned managed identity (keyless, no platform app). Upserts into the shared typed tables.
// Verifiable in a hosted env with the OIDC issuer configured.

import { getServiceDb } from "@/lib/db";
import {
	type CloudIdentity,
	cloudNetworks,
	cloudSubnets,
} from "@/lib/db/schema";
import { azureScopePath } from "../permissions/azure";
import { assumeAzureIdentity } from "../session/azure";
import { sealSensitive, softRemoveUnseen } from "./upsert";
import { workloadSubjectFor } from "@/lib/oidc/assertion-source";

const TIMEOUT_MS = 15_000;
const ARM = "https://management.azure.com";

/** Acquires an ARM bearer token as the customer managed identity against its tenant (keyless), or throws. */
async function azureToken(tenantId: string, clientId: string, subject: string): Promise<string> {
	const cred = assumeAzureIdentity(tenantId, clientId, subject);
	const t = await cred.getToken("https://management.azure.com/.default");
	if (!t?.token) throw new Error("Azure token acquisition returned no token");
	return t.token;
}

interface AzureSubnet {
	id?: string;
	name?: string;
	properties?: { addressPrefix?: string };
}
interface AzureVnet {
	id?: string;
	name?: string;
	location?: string;
	properties?: { subnets?: AzureSubnet[] };
}

async function armGet<T>(url: string, token: string): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		const res = await fetch(url, {
			headers: { Authorization: `Bearer ${token}` },
			signal: controller.signal,
		});
		if (!res.ok) throw new Error(`Azure ARM HTTP ${res.status}`);
		return await res.json();
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The ARM list of the virtual networks a connection can see. A resource-group-scoped connection lists
 * its own group: its role cannot list the subscription, and a network outside the group is one its
 * deploys could not use anyway.
 */
export function azureVnetListUrl(subscriptionId: string, resourceGroup?: string | null): string {
	const scope = azureScopePath({ subscriptionId, resourceGroup });
	return `${ARM}${scope}/providers/Microsoft.Network/virtualNetworks?api-version=2023-09-01`;
}

/** Syncs one Azure identity's virtual networks + subnets into the typed tables. */
export async function syncAzureInventory(
	identity: Pick<CloudIdentity, "id" | "credentials" | "org_id">,
): Promise<void> {
	const subscriptionId = identity.credentials.subscription_id;
	if (!subscriptionId) throw new Error("No Azure subscription id");
	const tenantId = identity.credentials.tenant_id;
	if (!tenantId) throw new Error("No Azure tenant id");
	const clientId = identity.credentials.client_id;
	if (!clientId) throw new Error("No Azure client id");
	const token = await azureToken(tenantId, clientId, workloadSubjectFor(identity.org_id));
	const db = getServiceDb();
	const identityId = identity.id;

	const vnets = await armGet<{ value?: AzureVnet[] }>(
		azureVnetListUrl(subscriptionId, identity.credentials.resource_group),
		token,
	);

	const seenNets: string[] = [];
	const seenSubs: string[] = [];
	for (const vnet of vnets.value ?? []) {
		if (!vnet.id) continue;
		seenNets.push(vnet.id);
		const now = new Date();
		const [row] = await db
			.insert(cloudNetworks)
			.values({
				cloud_identity_id: identityId,
				provider: "azure",
				region: vnet.location ?? null,
				native_id: vnet.id,
				name: vnet.name ?? null,
				last_seen: now,
				last_synced_at: now,
				removed_at: null,
			})
			.onConflictDoUpdate({
				target: [
					cloudNetworks.cloud_identity_id,
					cloudNetworks.provider,
					cloudNetworks.native_id,
				],
				set: {
					region: vnet.location ?? null,
					name: vnet.name ?? null,
					last_seen: now,
					last_synced_at: now,
					removed_at: null,
				},
			})
			.returning({ id: cloudNetworks.id });
		const networkRowId = row?.id ?? null;

		for (const sn of vnet.properties?.subnets ?? []) {
			if (!sn.id) continue;
			seenSubs.push(sn.id);
			const snNow = new Date();
			await db
				.insert(cloudSubnets)
				.values({
					cloud_identity_id: identityId,
					provider: "azure",
					region: vnet.location ?? null,
					native_id: sn.id,
					name: sn.name ?? null,
					network_id: networkRowId,
					sensitive: sealSensitive({ cidr_block: sn.properties?.addressPrefix ?? undefined }),
						last_seen: snNow,
					last_synced_at: snNow,
					removed_at: null,
				})
				.onConflictDoUpdate({
					target: [
						cloudSubnets.cloud_identity_id,
						cloudSubnets.provider,
						cloudSubnets.native_id,
					],
					set: {
						name: sn.name ?? null,
						network_id: networkRowId,
						sensitive: sealSensitive({ cidr_block: sn.properties?.addressPrefix ?? undefined }),
						last_seen: snNow,
						last_synced_at: snNow,
						removed_at: null,
					},
				});
		}
	}

	await softRemoveUnseen("cloud_networks", identityId, seenNets);
	await softRemoveUnseen("cloud_subnets", identityId, seenSubs);
}
