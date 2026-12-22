// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { BlockList, isIP } from "node:net";
import { recordActivity } from "@/lib/authz/activity";
import type { ResolvedScope } from "@/lib/authz/types";
import type { PairingCloud, PairingValues } from "@/lib/connectors/pairing";

// The Activity-log records of connector auto-pairing (lib/connectors/pairing.ts). Two events, both in
// `authz_activity_log`, so they show in the org's Activity log and travel on its audit-log stream:
//
//   · `connector_pairing.minted`   — a person's connect sheet minted a code: who, and for which cloud;
//   · `connector_pairing.redeemed` — a setup script delivered ids with that code: whose code it was,
//     the cloud, the ACCOUNT the ids name, and the class of network it came from.
//
// What a record never carries: the code (not even its hash), and the client IP itself — only its
// class (public, private, loopback, unknown). The account id is a public identifier, and it is the
// one fact an investigator needs: "which account was offered to this person's sheet".
//
// The redeem has no signed-in caller (it comes from a cloud shell), so its row is written as the
// MINTER — the person whose code was used — and the reason says the setup script sent it.

/** The Activity resource type both events are recorded on. */
const RESOURCE = "connector_pairing";

/** Private, shared and link-local ranges: a source in one of these is on someone's internal network. */
const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

/** Loopback ranges. */
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** The class of network a client address belongs to — what a record keeps instead of the address. */
export type IpClass = "public" | "private" | "loopback" | "unknown";

/** Classifies a client address; `unknown` when the proxy gave none, or it is not an address. */
export function ipClass(ip: string | null): IpClass {
	if (!ip) return "unknown";
	const family = isIP(ip);
	if (family === 0) return "unknown";
	const type = family === 4 ? "ipv4" : "ipv6";
	if (LOOPBACK.check(ip, type)) return "loopback";
	if (PRIVATE.check(ip, type)) return "private";
	return "public";
}

/**
 * The account the delivered ids name, as one id: the AWS or Alibaba account in the role ARN, the
 * Azure subscription (with its resource group when scoped), the GCP project id.
 */
export function pairingAccountId(values: PairingValues): string {
	switch (values.cloud) {
		case "aws":
			return values.roleArn.split(":")[4] ?? "";
		case "alibaba":
			return values.roleArn.split(":")[3] ?? "";
		case "azure":
			return values.resourceGroup ? `${values.subscriptionId}/${values.resourceGroup}` : values.subscriptionId;
		case "gcp":
			return values.projectId;
	}
}

/** The reason line of a redeem record. Pure, so a test can read exactly what lands. */
export function redeemedReason(values: PairingValues, source: IpClass): string {
	return `sent by the setup script · cloud ${values.cloud} · account ${pairingAccountId(values)} · from a ${source} network`;
}

/** Records that `actor`'s connect sheet minted a pairing code for `cloud`. Never blocks. */
export function recordPairingMinted(actor: ResolvedScope, pairingId: string, cloud: PairingCloud): void {
	recordActivity(actor, "connector_pairing.minted", { type: RESOURCE, id: pairingId }, {
		resourceName: `${cloud} connect sheet`,
		reason: `cloud ${cloud}`,
	});
}

/**
 * Records that a setup script redeemed the code of pairing `pairingId`, minted by `minter` in their
 * org, delivering `values` from a client at `ip` (recorded as its class only). Never blocks.
 */
export function recordPairingRedeemed(
	minter: ResolvedScope,
	pairingId: string,
	values: PairingValues,
	ip: string | null,
): void {
	recordActivity(minter, "connector_pairing.redeemed", { type: RESOURCE, id: pairingId }, {
		resourceName: `${values.cloud} connect sheet`,
		reason: redeemedReason(values, ipClass(ip)),
	});
}
