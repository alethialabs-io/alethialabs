// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The provider_config keys a design file may carry, per cloud and CLI component kind: the allow-list
// `designfile.ExportOptions.KnobAllowed` answers from. One function, two consumers: the generator
// that writes it into the CLI's tree (scripts/gen-provider-config-keys.ts) and the design file job's
// snapshot, which freezes it for the runner (lib/jobs/design-file-snapshot.ts) so the runner holds
// no copy of its own.

import { hasProviderConfig, settableProviderConfigKnobs } from "@/lib/cli/provider-config-knobs";
import { COMPONENT_KINDS } from "@/lib/cli/project-components";
import { CLOUD_PROVIDER_SLUGS } from "@/lib/cloud-providers/provider-slug";

/** cloud → CLI component kind → the settable provider_config keys, sorted. Empty lists are left out. */
export type ProviderConfigKeys = Record<string, Record<string, string[]>>;

/** The settable keys for every cloud and every CLI kind with a provider_config column. */
export function providerConfigKeys(): ProviderConfigKeys {
	const out: ProviderConfigKeys = {};
	for (const cloud of [...CLOUD_PROVIDER_SLUGS].sort()) {
		const kinds: Record<string, string[]> = {};
		for (const kind of [...COMPONENT_KINDS].sort()) {
			if (!hasProviderConfig(kind)) continue;
			const keys = settableProviderConfigKnobs(cloud, kind)
				.map((k) => k.name)
				.sort();
			if (keys.length > 0) kinds[kind] = keys;
		}
		if (Object.keys(kinds).length > 0) out[cloud] = kinds;
	}
	return out;
}
