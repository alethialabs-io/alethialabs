// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A hidden cloud that can be PROVISIONED, for the tests that need one.
//
// The refusals of #6811/#6964 (plan, deploy, build, a cross-account connector) are about a project
// or connector on a cloud this deployment does not offer. Since the founder's ruling of 2026-12-10
// every provisionable cloud is offered, and the clouds that are still hidden (DigitalOcean, Civo)
// cannot be provisioned at all, so the real catalog has no cloud those paths can be exercised on.
//
// `hideCloudInCatalog` marks one cloud `hidden` in the generated catalog for each test of the
// enclosing `describe` and puts the catalog's own value back afterwards. The server reads
// `CLOUD_AVAILABILITY` on every call (lib/cloud-providers/availability.ts), so the code under test
// runs exactly the path a cloud hidden in catalog.json would take; nothing else is replaced, and the
// operator setting (`withHiddenClouds`) re-enables it as it would a real hidden cloud.

import { afterEach, beforeEach } from "vitest";
import { CLOUD_AVAILABILITY, type ConnectableCloudSlug } from "@/lib/cloud-providers/generated/catalog";

/** Marks `slug` hidden in the generated catalog for every test of the enclosing block. */
export function hideCloudInCatalog(slug: ConnectableCloudSlug): void {
	const original = CLOUD_AVAILABILITY[slug];
	beforeEach(() => {
		CLOUD_AVAILABILITY[slug] = "hidden";
	});
	afterEach(() => {
		CLOUD_AVAILABILITY[slug] = original;
	});
}
