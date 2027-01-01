// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The carry rule for a service's exposure across a design save (#10685): the input's own value wins,
// an omitted key keeps its own stored row's value, a new name is private, and a hostname never
// survives onto a private service. The stored rows are indexed under their names AFTER a save's explicit
// renames (#10694, lib/projects/write-components.ts), so a renamed service keeps its exposure there;
// here, with no rename said, a new name is a new service.

import { describe, expect, it } from "vitest";
import { carriedServiceExposure, exposureByName } from "@/lib/projects/service-exposure";

const prior = exposureByName([
	{ name: "web", public: true, hostname: null },
	{ name: "shop", public: true, hostname: "store" },
	{ name: "worker", public: false, hostname: null },
]);

describe("carriedServiceExposure", () => {
	it("keeps a backfilled public service public when the design leaves the key out", () => {
		expect(carriedServiceExposure({ name: "web" }, prior)).toEqual({ public: true, hostname: null });
	});

	it("keeps an earlier hostname with its public service", () => {
		expect(carriedServiceExposure({ name: "shop" }, prior)).toEqual({ public: true, hostname: "store" });
	});

	it("keeps a private service private", () => {
		expect(carriedServiceExposure({ name: "worker" }, prior)).toEqual({ public: false, hostname: null });
	});

	it("makes a new service private with no hostname", () => {
		expect(carriedServiceExposure({ name: "api" }, prior)).toEqual({ public: false, hostname: null });
		expect(carriedServiceExposure({ name: "api" }, undefined)).toEqual({ public: false, hostname: null });
	});

	it("lets the input's own values win", () => {
		expect(carriedServiceExposure({ name: "web", public: false }, prior)).toEqual({ public: false, hostname: null });
		expect(carriedServiceExposure({ name: "worker", public: true, hostname: "jobs" }, prior)).toEqual({ public: true, hostname: "jobs" });
		expect(carriedServiceExposure({ name: "shop", hostname: null }, prior)).toEqual({ public: true, hostname: null });
	});

	it("never carries a hostname onto a service that ends up private", () => {
		expect(carriedServiceExposure({ name: "shop", public: false }, prior)).toEqual({ public: false, hostname: null });
	});

	it("reads a null public as unset", () => {
		expect(carriedServiceExposure({ name: "web", public: null }, prior)).toEqual({ public: true, hostname: null });
	});

	it("a name with no stored row and no rename said is a new service, so it is private", () => {
		expect(carriedServiceExposure({ name: "website" }, prior)).toEqual({ public: false, hostname: null });
	});

	it("a service renamed explicitly keeps its exposure once the stored rows are indexed under the new name", () => {
		const renamed = exposureByName([{ name: "storefront", public: true, hostname: "store" }]);
		expect(carriedServiceExposure({ name: "storefront" }, renamed)).toEqual({ public: true, hostname: "store" });
	});
});
