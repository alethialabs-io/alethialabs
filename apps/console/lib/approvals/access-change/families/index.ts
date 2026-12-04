// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The registry of access-change families (EDN-P1, #8737): one module per identity setting, each owned
// by that setting's parity unit, composed here once so no unit edits a shared file. A unit registers
// its family by replacing the `null` in its own module (./sso-policy.ts, …) with a
// `defineAccessChangeFamily(…)`; this table, the engine and the approvals surface pick it up.

import type { AccessFeature } from "@/lib/ai/mcp/identity/contract";
import type { AccessChangeFamilies, AccessChangeFamily } from "../family";
import { AUDIT_STREAM_FAMILY } from "./audit-stream";
import { GROUP_MAPPING_FAMILY } from "./group-mapping";
import { SCIM_FAMILY } from "./scim";
import { SIGN_IN_POLICY_FAMILY } from "./sign-in-policy";
import { SSO_POLICY_FAMILY } from "./sso-policy";

/** Every feature's family, or null where none is registered yet. Typed by feature, so none is missed. */
const FAMILIES: Record<AccessFeature, AccessChangeFamily | null> = {
	sso_policy: SSO_POLICY_FAMILY,
	group_mapping: GROUP_MAPPING_FAMILY,
	scim: SCIM_FAMILY,
	audit_stream: AUDIT_STREAM_FAMILY,
	sign_in_policy: SIGN_IN_POLICY_FAMILY,
};

/** The registered families: what the engine resolves a recorded change's write through. */
export const registeredFamilies: AccessChangeFamilies = (feature) => {
	const family = FAMILIES[feature];
	// A family declared under the wrong feature's module would apply one setting's change as another's.
	if (family && family.feature !== feature) {
		throw new Error(`access change: the family registered for ${feature} declares ${family.feature}`);
	}
	return family;
};
