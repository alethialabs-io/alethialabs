// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A render wrapper for a component that reads through TanStack Query but whose test is about
// something else. Its queries are DISABLED by default, so nothing is fetched and every read stays
// in its loading state (`data` undefined) — the component falls back exactly as it does while a read
// is in flight. A test about what a read answers stubs it and renders under its own client instead.
//
// The create-a-team sheet needs this since #8541: it reads `billing.salesOpen` (the request's
// default currency) to price the plan the way the Upgrade to Pro sheet does.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

/** Wraps `children` in a fresh QueryClient whose queries never run (pass as RTL's `wrapper`). */
export function QuietQueryClient({ children }: { children: ReactNode }) {
	// One client for the wrapper's life, so a `rerender` keeps it.
	const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { enabled: false } } }));
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
