// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The undelegated-domain check (#10685, "must fail well"): the zone's name servers from the deploy's
// outputs, the registrar's delegation from one NS lookup, and the rule between them. The lookup is
// injected, so nothing here touches the network.

import { describe, expect, it } from "vitest";
import {
	checkDnsDelegation,
	compareDelegation,
	type NsLookup,
	zoneNameServersFromOutputs,
} from "@/lib/gitops/dns-delegation";

const ROUTE53 = ["ns-1.awsdns-01.org.", "ns-2.awsdns-02.co.uk.", "ns-3.awsdns-03.com.", "ns-4.awsdns-04.net."];
const OUTPUTS = { route53_name_servers: { value: ROUTE53, type: ["list", "string"], sensitive: false } };
const NOW = new Date("2027-01-01T12:00:00Z");

/** A lookup that answers `servers`. */
const answers = (servers: string[]): NsLookup => async () => servers;
/** A lookup that fails with the DNS error `code`. */
const fails = (code: string): NsLookup => async () => {
	throw Object.assign(new Error(code), { code });
};

describe("zoneNameServersFromOutputs", () => {
	it("reads each cloud's output, raw or as tofu's { value }, normalised and sorted", () => {
		expect(zoneNameServersFromOutputs(OUTPUTS)).toEqual([
			"ns-1.awsdns-01.org",
			"ns-2.awsdns-02.co.uk",
			"ns-3.awsdns-03.com",
			"ns-4.awsdns-04.net",
		]);
		expect(zoneNameServersFromOutputs({ azure_dns_name_servers: ["NS1-01.Azure-DNS.com."] })).toEqual([
			"ns1-01.azure-dns.com",
		]);
		expect(zoneNameServersFromOutputs({ dns_name_servers: { value: ["hydrogen.ns.hetzner.com"] } })).toEqual([
			"hydrogen.ns.hetzner.com",
		]);
	});

	it("is empty when the deploy created no zone", () => {
		expect(zoneNameServersFromOutputs({ route53_name_servers: { value: [] } })).toEqual([]);
		expect(zoneNameServersFromOutputs({})).toEqual([]);
		expect(zoneNameServersFromOutputs(null)).toEqual([]);
		expect(zoneNameServersFromOutputs({ route53_name_servers: "not a list" })).toEqual([]);
	});
});

describe("compareDelegation", () => {
	const zone = ["a.ns.example", "b.ns.example"];
	it("is delegated when every server found is the zone's, a subset included", () => {
		expect(compareDelegation(zone, ["b.ns.example.", "A.NS.EXAMPLE"])).toBe("delegated");
		expect(compareDelegation(zone, ["a.ns.example"])).toBe("delegated");
	});
	it("is not delegated when a server found is another's, or none was found", () => {
		expect(compareDelegation(zone, ["a.ns.example", "ns1.registrar-parking.example"])).toBe("not_delegated");
		expect(compareDelegation(zone, [])).toBe("not_delegated");
	});
	it("claims nothing when the lookup failed", () => {
		expect(compareDelegation(zone, null)).toBe("unknown");
	});
});

describe("checkDnsDelegation", () => {
	it("says not delegated and lists the zone's servers when the registrar points elsewhere", async () => {
		const got = await checkDnsDelegation(
			"Shop.Example.com",
			OUTPUTS,
			answers(["ns1.registrar-parking.example."]),
			NOW,
		);
		expect(got).toEqual({
			domain: "shop.example.com",
			state: "not_delegated",
			zoneNameServers: ["ns-1.awsdns-01.org", "ns-2.awsdns-02.co.uk", "ns-3.awsdns-03.com", "ns-4.awsdns-04.net"],
			registrarNameServers: ["ns1.registrar-parking.example"],
			checkedAt: "2027-01-01T12:00:00.000Z",
		});
	});

	it("says delegated once the registrar points at the zone", async () => {
		const got = await checkDnsDelegation("shop.example.com", OUTPUTS, answers(ROUTE53), NOW);
		expect(got?.state).toBe("delegated");
	});

	it.each(["ENOTFOUND", "ENODATA"])("reads %s as delegated nowhere", async (code) => {
		const got = await checkDnsDelegation("shop.example.com", OUTPUTS, fails(code), NOW);
		expect(got?.state).toBe("not_delegated");
		expect(got?.registrarNameServers).toEqual([]);
	});

	it.each(["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED"])("reads %s as unknown, never as misconfigured", async (code) => {
		expect((await checkDnsDelegation("shop.example.com", OUTPUTS, fails(code), NOW))?.state).toBe("unknown");
	});

	it("checks nothing without a domain, with a name it would refuse, or without a created zone", async () => {
		let asked = 0;
		const counting: NsLookup = async () => {
			asked++;
			return [];
		};
		expect(await checkDnsDelegation(null, OUTPUTS, counting, NOW)).toBeNull();
		expect(await checkDnsDelegation("", OUTPUTS, counting, NOW)).toBeNull();
		expect(await checkDnsDelegation("not a domain; rm -rf", OUTPUTS, counting, NOW)).toBeNull();
		expect(await checkDnsDelegation("localhost", OUTPUTS, counting, NOW)).toBeNull();
		expect(await checkDnsDelegation("shop.example.com", {}, counting, NOW)).toBeNull();
		expect(asked).toBe(0);
	});
});
