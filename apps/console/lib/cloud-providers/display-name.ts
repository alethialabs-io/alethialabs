// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The name a person reads for each cloud, and the order the clouds are listed in. The catalogue's
// `name` is the vendor's full name ("Google Cloud Platform", "Amazon Web Services"), too long for a
// button or a row, and its `shortName` is an abbreviation ("GCP") the approved designs do not use.
// This is the one table between the two, so the Connectors page and the Create project page name a
// cloud the same way. Pure: no server imports, safe in a client component.

import type { CloudProviderSlug } from "./generated/catalog";

const DISPLAY_NAMES: Readonly<Record<CloudProviderSlug, string>> = {
	aws: "AWS",
	azure: "Azure",
	gcp: "Google Cloud",
	hetzner: "Hetzner",
	alibaba: "Alibaba Cloud",
};

/** Where each cloud sits when a list of them is drawn: the approved designs' order. */
const DISPLAY_RANK: Readonly<Record<CloudProviderSlug, number>> = {
	aws: 0,
	azure: 1,
	gcp: 2,
	hetzner: 3,
	alibaba: 4,
};

/** The name a person reads for a cloud ("Google Cloud", not "GCP" or "Google Cloud Platform"). */
export function cloudDisplayName(slug: CloudProviderSlug): string {
	return DISPLAY_NAMES[slug];
}

/** The display name for a slug read as a plain string (a catalogue row), or undefined when it is not a cloud. */
export function cloudDisplayNameOf(slug: string): string | undefined {
	const byString: Readonly<Record<string, string>> = DISPLAY_NAMES;
	return Object.hasOwn(byString, slug) ? byString[slug] : undefined;
}

/** Sorts clouds into the approved designs' order (AWS, Azure, Google Cloud, Hetzner, Alibaba Cloud). */
export function byCloudDisplayOrder(a: CloudProviderSlug, b: CloudProviderSlug): number {
	return DISPLAY_RANK[a] - DISPLAY_RANK[b];
}
