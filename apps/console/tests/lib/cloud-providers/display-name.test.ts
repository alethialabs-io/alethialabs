// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One name per cloud for a person to read, and one order to list the clouds in: the Create project
// page's connect buttons and the Connectors page's rows read them from here.

import { describe, expect, it } from "vitest";

import type { CloudProviderSlug } from "@/lib/cloud-providers";
import {
	byCloudDisplayOrder,
	cloudDisplayName,
	cloudDisplayNameOf,
} from "@/lib/cloud-providers/display-name";
import { CLOUD_PROVIDER_SLUGS } from "@/lib/cloud-providers/provider-slug";

describe("cloudDisplayName", () => {
	it("says Google Cloud, not the abbreviation or the vendor's full name", () => {
		expect(cloudDisplayName("gcp")).toBe("Google Cloud");
		expect(cloudDisplayName("aws")).toBe("AWS");
	});

	it("names every provisioning cloud, and gives each its own place in the order", () => {
		for (const slug of CLOUD_PROVIDER_SLUGS) expect(cloudDisplayName(slug)).not.toBe("");
		const ordered = [...CLOUD_PROVIDER_SLUGS].sort(byCloudDisplayOrder);
		ordered.slice(1).forEach((slug, i) => {
			const before = ordered[i];
			if (before === undefined) throw new Error("no cloud before this one");
			expect(byCloudDisplayOrder(before, slug)).toBeLessThan(0);
		});
	});

	it("reads a plain string, and answers nothing for a slug that is not a cloud", () => {
		expect(cloudDisplayNameOf("azure")).toBe("Azure");
		expect(cloudDisplayNameOf("github")).toBeUndefined();
		expect(cloudDisplayNameOf("toString")).toBeUndefined();
	});
});

describe("byCloudDisplayOrder", () => {
	it("puts the clouds in the approved design's order", () => {
		const mixed: CloudProviderSlug[] = ["hetzner", "gcp", "azure", "aws"];
		expect(mixed.sort(byCloudDisplayOrder)).toEqual(["aws", "azure", "gcp", "hetzner"]);
	});
});
