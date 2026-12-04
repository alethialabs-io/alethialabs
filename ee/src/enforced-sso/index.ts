// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Enforced single sign-on (EDN-E5): members of an organization must sign in through its identity provider.
//
// Not built yet: this entry holds the module's place in ../index's registry and registers nothing.
// The unit that builds the module replaces it with the members it provides (../feature
// `EnterpriseFeature`) and sets `built: true` here; ../index does not change.

import { type EnterpriseFeature, notBuilt } from "../feature";

/** This module's registry entry. */
export const feature: EnterpriseFeature = notBuilt("enforced-sso");
