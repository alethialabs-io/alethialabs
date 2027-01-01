// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whether the registrar sends a domain to the zone Alethia created for it (#10685, "must fail well").
//
// A deploy creates the environment's DNS zone in the customer's cloud and reports the zone's name
// servers as a tofu output. Records and certificates in that zone only work once the registrar of the
// domain delegates to those servers, which nobody but the customer can do. Until then the person is
// told "set these name servers" with the list.
//
// THE CHECK is one NS lookup of the domain through the console's resolver, with a short timeout. It is
// made when the deploy status is read, never on a timer of our own, so it is re-checked exactly as
// often as somebody looks, and it stops the moment nobody does. A lookup that times out or fails for
// any reason other than "no such name" / "no NS record" answers `unknown`: the console does not tell a
// person their domain is misconfigured on the strength of a resolver hiccup.

import { Resolver } from "node:dns/promises";
import { z } from "zod";

/** The tofu outputs that carry the created zone's name servers, one per cloud's template. */
const NAME_SERVER_OUTPUTS = [
	"route53_name_servers",
	"azure_dns_name_servers",
	"dns_name_servers",
	"cloud_dns_name_servers",
	"alidns_name_servers",
] as const;

/** How long one lookup may take before the answer is `unknown`. */
export const DELEGATION_LOOKUP_TIMEOUT_MS = 2500;

/** A DNS name the lookup will accept: letters, digits and hyphens in dot-separated labels. */
const domainSchema = z
	.string()
	.trim()
	.toLowerCase()
	.max(253)
	.regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\.?$/);

/** One output entry: a raw list, or tofu's `{ value: [...] }`. */
const nameServerOutputSchema = z.union([
	z.array(z.string()),
	z.object({ value: z.array(z.string()) }).transform((o) => o.value),
]);

/** The delegation of one environment's domain, as the deploy status carries it. */
export interface DnsDelegationStatus {
	domain: string;
	/**
	 * `delegated`: the registrar sends the domain to the zone's servers. `not_delegated`: it sends it
	 * elsewhere, or nowhere. `unknown`: the lookup failed; nothing is claimed.
	 */
	state: "delegated" | "not_delegated" | "unknown";
	/** The zone's name servers: what the registrar must be set to. */
	zoneNameServers: string[];
	/** What the lookup found; empty when it found none or failed. */
	registrarNameServers: string[];
	/** When the lookup was made (ISO). */
	checkedAt: string;
}

/** A name server as compared: lower case, without the trailing root dot. */
function normalise(ns: string): string {
	return ns.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * The created zone's name servers from a deploy's tofu outputs, normalised and de-duplicated. Empty
 * when the deploy created no zone (DNS off, or the customer brought their own).
 */
export function zoneNameServersFromOutputs(outputs: Record<string, unknown> | null | undefined): string[] {
	if (!outputs) return [];
	for (const key of NAME_SERVER_OUTPUTS) {
		const parsed = nameServerOutputSchema.safeParse(outputs[key]);
		if (parsed.success && parsed.data.length > 0) {
			return [...new Set(parsed.data.map(normalise).filter(Boolean))].sort();
		}
	}
	return [];
}

/**
 * Compares what the registrar delegates to with the zone's servers. Delegated when the lookup found at
 * least one server and every server it found is one of the zone's: a registrar set to a subset of the
 * zone's servers still resolves, and one server outside the set means some answers come from a zone
 * Alethia does not write. `found === null` is a failed lookup.
 */
export function compareDelegation(
	zoneNameServers: readonly string[],
	found: readonly string[] | null,
): DnsDelegationStatus["state"] {
	if (found === null) return "unknown";
	const zone = new Set(zoneNameServers.map(normalise));
	const got = found.map(normalise);
	return got.length > 0 && got.every((ns) => zone.has(ns)) ? "delegated" : "not_delegated";
}

/** The lookup the check makes; a seam so the check can be tested without a network. */
export type NsLookup = (domain: string) => Promise<string[]>;

/** The error codes that mean "the registrar delegates this name nowhere", not "the lookup failed". */
const NOT_DELEGATED_CODES = new Set(["ENOTFOUND", "ENODATA"]);

/** Reads a DNS error's code without a cast; undefined when it has none. */
function errorCode(err: unknown): string | undefined {
	if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
	return typeof err.code === "string" ? err.code : undefined;
}

/** The console resolver's NS lookup, bounded by {@link DELEGATION_LOOKUP_TIMEOUT_MS} and one try. */
export const resolverNsLookup: NsLookup = (domain) =>
	new Resolver({ timeout: DELEGATION_LOOKUP_TIMEOUT_MS, tries: 1 }).resolveNs(domain);

/**
 * Checks the delegation of `domain` against the zone's servers from the latest deploy's outputs. Null
 * when there is nothing to check: no domain, a name the lookup would refuse, or no zone created by the
 * deploy.
 */
export async function checkDnsDelegation(
	domain: string | null | undefined,
	outputs: Record<string, unknown> | null | undefined,
	lookup: NsLookup = resolverNsLookup,
	now: Date = new Date(),
): Promise<DnsDelegationStatus | null> {
	const name = domainSchema.safeParse(domain ?? "");
	const zoneNameServers = zoneNameServersFromOutputs(outputs);
	if (!name.success || zoneNameServers.length === 0) return null;
	const fqdn = name.data.replace(/\.$/, "");
	let found: string[] | null;
	try {
		found = (await lookup(fqdn)).map(normalise).sort();
	} catch (err) {
		found = NOT_DELEGATED_CODES.has(errorCode(err) ?? "") ? [] : null;
	}
	return {
		domain: fqdn,
		state: compareDelegation(zoneNameServers, found),
		zoneNameServers,
		registrarNameServers: found ?? [],
		checkedAt: now.toISOString(),
	};
}
