// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE one reading of `BILLING_PROVIDER` — where a NEW sale goes. Its own module, importing nothing but
// zod and the closed provider list, so the paid-conversion gate (lib/billing/eligibility.ts) can ask
// which seller's market table applies without importing the adapters behind select.ts (Paddle's
// client, its webhook, its documents). select.ts re-exports it, so every existing caller keeps one
// reading. Server-only.

import { z } from "zod";
import { BILLING_PROVIDERS, type BillingProviderId } from "@/lib/db/schema/billing-provider";

type Env = Readonly<Record<string, string | undefined>>;

const salesProviderSchema = z.enum(BILLING_PROVIDERS);

/**
 * The instance's sales provider, from `BILLING_PROVIDER` (trimmed, exact lower-case match); null when
 * unset, blank or not one of `BILLING_PROVIDERS`. Fails closed: null means NO provider, never a guess.
 */
export function salesProvider(env: Env = process.env): BillingProviderId | null {
	const parsed = salesProviderSchema.safeParse(env.BILLING_PROVIDER?.trim());
	return parsed.success ? parsed.data : null;
}
