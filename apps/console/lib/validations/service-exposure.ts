// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The design rules for a public service (#10685), the ones that read more than one service or the
// environment's DNS, so the per-service contract refinement (design-contract.ts) cannot state them:
//
//   (a) a public service needs the environment's DNS turned on, with a domain: its address is
//       `<label>.<domain>`, and without DNS nothing publishes a record or issues a certificate;
//   (b) two public services of one environment may not answer on one label — the renderer would
//       refuse both Ingresses (packages/core/manifests), so the design refuses them first.
//
// The third rule — an address another environment of the same organization already serves — needs a
// database read and runs at save (lib/projects/service-exposure.ts, assertServiceHostnamesUnclaimed).
//
// ZOD ONLY, like design-contract.ts: project-form.schema.ts imports this into client bundles.

import type { z } from "zod";
import { designFieldOffered } from "@/lib/validations/design-contract";

/**
 * Refuses a public service in an environment with no domain. The rule is the renderer's and migration
 * 0242's (a domain, whether or not the DNS switch is on), so no backfilled service becomes unsavable.
 */
export const PUBLIC_SERVICE_NEEDS_DOMAIN_REASON =
	"A public service needs a domain for this environment. Set a domain on the DNS node, or make the service private.";
/** Refuses two public services of one environment on one hostname. */
export const PUBLIC_HOSTNAME_DUPLICATE_REASON =
	"Another public service in this environment answers on this hostname. Give one of them its own hostname, or make one private.";
/** Refuses an address another environment of the same organization already serves. */
export const PUBLIC_HOSTNAME_CLAIMED_REASON =
	"Another environment in this organization already serves this address. Choose another hostname, or make that environment's service private first.";

/** The DNS-1123 label length limit. */
const DNS_LABEL_MAX = 63;

/**
 * A service name as the renderer turns it into a DNS label: lowercased, `-`, `_`, `/`, space and `.`
 * folded to `-`, everything else dropped, cut to 63 characters, then trimmed of hyphens. Mirrors
 * packages/core/manifests dns1123 (dns1123Max) — change both together.
 */
export function serviceDnsLabel(name: string): string {
	let out = "";
	for (const ch of name.trim().toLowerCase()) {
		if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
		else if (ch === "-" || ch === "_" || ch === "/" || ch === " " || ch === ".") out += "-";
	}
	if (out.length > DNS_LABEL_MAX) out = out.slice(0, DNS_LABEL_MAX);
	return out.replace(/^-+|-+$/g, "");
}

/** The label a public service answers on: its hostname, else its name as a DNS label. */
export function servicePublicLabel(service: { name: string; hostname?: string | null }): string {
	return service.hostname ? service.hostname : serviceDnsLabel(service.name);
}

/** A domain as two addresses are compared: trimmed, lowercased, without a trailing dot. */
export function normalizeServiceDomain(domain: string | null | undefined): string {
	return (domain ?? "").trim().toLowerCase().replace(/\.+$/, "");
}

/** The parts of a design these rules read. */
export interface ServiceExposureDesignSubject {
	dns?: { enabled?: boolean | null; domain_name?: string | null } | null;
	services?: ReadonlyArray<{ name: string; public?: boolean | null; hostname?: string | null }>;
}

/** The gate lookup, injectable so a test can run the rules with the fields un-offered. */
type OfferedLookup = (kind: "service" | "cluster", key: string) => boolean;

/**
 * Rules (a) and (b) over a whole design, as issues on `services.<i>.public` / `services.<i>.hostname`
 * (or `.name` when the collision comes from the name). Nothing runs while `public` is not offered.
 */
export function refineDesignServiceExposure(
	design: ServiceExposureDesignSubject,
	ctx: z.RefinementCtx,
	offered: OfferedLookup = designFieldOffered,
): void {
	if (!offered("service", "public")) return;
	const services = design.services ?? [];
	const hasDomain = normalizeServiceDomain(design.dns?.domain_name) !== "";
	const firstByLabel = new Map<string, number>();
	services.forEach((service, i) => {
		if (service.public !== true) return;
		if (!hasDomain) {
			ctx.addIssue({ code: "custom", path: ["services", i, "public"], message: PUBLIC_SERVICE_NEEDS_DOMAIN_REASON });
			return;
		}
		const label = servicePublicLabel(service);
		// An empty label is a name the renderer refuses on its own (NameCollisions); not this rule's.
		if (!label) return;
		const first = firstByLabel.get(label);
		if (first === undefined) {
			firstByLabel.set(label, i);
			return;
		}
		ctx.addIssue({
			code: "custom",
			path: ["services", i, service.hostname ? "hostname" : "name"],
			message: PUBLIC_HOSTNAME_DUPLICATE_REASON,
		});
	});
}
