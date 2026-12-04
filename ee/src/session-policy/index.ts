// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Second factor and session policy (EDN-E9): what a session must prove, and how long it may live.
//
// Not built yet: this entry holds the module's place in ../index's registry and registers nothing.
// The unit that builds the module replaces it with the members it provides (../feature
// `EnterpriseFeature`) and sets `built: true` here; ../index does not change.

import { type EnterpriseFeature, notBuilt } from "../feature";

/** This module's registry entry. */
export const feature: EnterpriseFeature = notBuilt("session-policy");
