// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The server's answer to "which clouds does this deployment offer". The offered set is fixed here
// BY DECISION (2026-12-10, superseding 2026-11-17): AWS, GCP, Azure, Alibaba and Hetzner are
// offered; DigitalOcean and Civo are hidden. Deriving the expectation from the catalog would pass on
// any catalog.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	assertCloudOffered,
	CloudNotOfferedError,
	enabledHiddenClouds,
	HIDDEN_CLOUDS_ENV,
	HiddenCloudsConfigError,
	isCloudOffered,
	offeredClouds,
	withHiddenClouds,
} from "@/lib/cloud-providers/availability";

/** Returns the thrown value of `fn`, or fails the test when it does not throw. */
function thrownBy(fn: () => unknown): unknown {
	try {
		fn();
	} catch (err) {
		return err;
	}
	throw new Error("expected a throw");
}

let saved: string | undefined;

beforeEach(() => {
	saved = process.env[HIDDEN_CLOUDS_ENV];
	delete process.env[HIDDEN_CLOUDS_ENV];
});

afterEach(() => {
	if (saved === undefined) delete process.env[HIDDEN_CLOUDS_ENV];
	else process.env[HIDDEN_CLOUDS_ENV] = saved;
});

describe("with the setting unset", () => {
	it("offers the five launch clouds, in catalog order", () => {
		expect(offeredClouds()).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner"]);
	});

	it("does not offer a hidden cloud", () => {
		for (const slug of ["digitalocean", "civo"]) {
			expect(isCloudOffered(slug)).toBe(false);
		}
	});

	it("does not offer something that is not a cloud", () => {
		for (const slug of ["", "AWS", " aws", "nimbus", "toString"]) {
			expect(isCloudOffered(slug)).toBe(false);
		}
	});

	it("names nothing as re-enabled", () => {
		expect(enabledHiddenClouds()).toEqual([]);
	});
});

describe("assertCloudOffered", () => {
	it("passes for an offered cloud", () => {
		expect(() => assertCloudOffered("hetzner")).not.toThrow();
	});

	it("refuses a hidden cloud by its full name, with no reason and no date", () => {
		const err = thrownBy(() => assertCloudOffered("digitalocean"));
		expect(err).toBeInstanceOf(CloudNotOfferedError);
		if (!(err instanceof CloudNotOfferedError)) return;
		expect(err.message).toBe("DigitalOcean is not available in this release.");
		expect(err.slug).toBe("digitalocean");
	});

	it("refuses an unknown slug without echoing it in the message", () => {
		const err = thrownBy(() => assertCloudOffered("nimbus"));
		expect(err).toBeInstanceOf(CloudNotOfferedError);
		if (!(err instanceof CloudNotOfferedError)) return;
		expect(err.message).toBe("This cloud is not available in this release.");
		expect(err.slug).toBe("nimbus");
	});
});

describe("the operator setting", () => {
	it("re-enables exactly the hidden cloud it names", () => {
		process.env[HIDDEN_CLOUDS_ENV] = "digitalocean";
		expect(offeredClouds()).toEqual(["aws", "gcp", "azure", "alibaba", "digitalocean", "hetzner"]);
		expect(isCloudOffered("digitalocean")).toBe(true);
		expect(isCloudOffered("civo")).toBe(false);
		expect(() => assertCloudOffered("digitalocean")).not.toThrow();
	});

	it("accepts spaces, blank items and repeats", () => {
		process.env[HIDDEN_CLOUDS_ENV] = " civo , ,digitalocean,civo,";
		expect(enabledHiddenClouds()).toEqual(["civo", "digitalocean"]);
		expect(offeredClouds()).toEqual(["aws", "gcp", "azure", "alibaba", "digitalocean", "hetzner", "civo"]);
	});

	it("cannot remove an available cloud", () => {
		process.env[HIDDEN_CLOUDS_ENV] = "aws";
		expect(offeredClouds()).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner"]);
	});

	it("treats an empty value as unset", () => {
		process.env[HIDDEN_CLOUDS_ENV] = "";
		expect(offeredClouds()).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner"]);
	});

	it("fails on an item that is not a cloud slug, naming every such item", () => {
		process.env[HIDDEN_CLOUDS_ENV] = "digitalocean,nimbus,Civo";
		const err = thrownBy(() => offeredClouds());
		expect(err).toBeInstanceOf(HiddenCloudsConfigError);
		if (!(err instanceof HiddenCloudsConfigError)) return;
		expect(err.unknown).toEqual(["nimbus", "Civo"]);
		expect(err.message).toContain("ALETHIA_ENABLE_HIDDEN_CLOUDS");
		expect(() => isCloudOffered("aws")).toThrow(HiddenCloudsConfigError);
	});
});

describe("withHiddenClouds", () => {
	it("offers the named clouds inside the callback only", async () => {
		const inside = await withHiddenClouds(["digitalocean"], () => isCloudOffered("digitalocean"));
		expect(inside).toBe(true);
		expect(isCloudOffered("digitalocean")).toBe(false);
		expect(process.env[HIDDEN_CLOUDS_ENV]).toBeUndefined();
	});

	it("awaits an async callback before restoring", async () => {
		const inside = await withHiddenClouds(["civo"], async () => {
			await Promise.resolve();
			return offeredClouds();
		});
		expect(inside).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner", "civo"]);
		expect(isCloudOffered("civo")).toBe(false);
	});

	it("puts a previous value back, also when the callback throws", async () => {
		process.env[HIDDEN_CLOUDS_ENV] = "civo";
		await expect(
			withHiddenClouds(["digitalocean"], () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(process.env[HIDDEN_CLOUDS_ENV]).toBe("civo");
	});

	it("replaces the setting, it does not add to it", async () => {
		process.env[HIDDEN_CLOUDS_ENV] = "civo";
		const inside = await withHiddenClouds(["digitalocean"], () => offeredClouds());
		expect(inside).toEqual(["aws", "gcp", "azure", "alibaba", "digitalocean", "hetzner"]);
	});
});
