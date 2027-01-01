// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The carry rule for a service's exposure across a design save (#10685): the input's own value wins,
// an omitted key keeps the earlier row's value by NAME, a new name is private, and a hostname never
// survives onto a private service. The rename case is pinned as the stated gap, not as a feature.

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

	it("THE GAP: a service renamed in one save is a new name, so it is private", () => {
		expect(carriedServiceExposure({ name: "website" }, prior)).toEqual({ public: false, hostname: null });
	});
});
