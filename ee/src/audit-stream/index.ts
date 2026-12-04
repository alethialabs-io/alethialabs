// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Audit-log streaming (EDN-E8): an organization's activity log is delivered to a destination it owns.
//
// Not built yet: this entry holds the module's place in ../index's registry and registers nothing.
// The unit that builds the module replaces it with the members it provides (../feature
// `EnterpriseFeature`) and sets `built: true` here; ../index does not change.

import { type EnterpriseFeature, notBuilt } from "../feature";

/** This module's registry entry. */
export const feature: EnterpriseFeature = notBuilt("audit-stream");
