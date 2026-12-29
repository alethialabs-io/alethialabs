"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The organization's billing currency for a price a page prints outside a checkout: "EUR in the EU,
// USD everywhere else" (ruling 2026-12-29). The server decides it (`billing.salesOpen` →
// `orgSaleCurrency`: a live subscription's currency, else the declared billing country's, else the
// request's country), so a page and the charge cannot disagree. Needs a QueryClientProvider.

import { useQuery } from "@tanstack/react-query";
import type { SupportedCurrency } from "@repo/plan-catalog";
import { orpc } from "@/lib/rpc/client";

/** The organization's billing currency; USD until the server answers (and if it cannot). */
export function useOrgSaleCurrency(): SupportedCurrency {
	const sales = useQuery(orpc.billing.salesOpen.queryOptions({ staleTime: Infinity, retry: 1 }));
	return sales.data?.currency ?? "usd";
}
