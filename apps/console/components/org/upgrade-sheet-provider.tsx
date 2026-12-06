"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One shared UpgradeOrgSheet mounted per org shell, opened from anywhere via
// `useUpgradeSheet().openUpgrade()`. Every "Upgrade to Pro" CTA (sidebar, usage/overview
// cards, feature upsells, the billing panel) opens THIS sheet in place instead of routing
// to /settings/billing — the upgrade is a purchase, not a page. The sheet only mints a
// subscription intent when it actually opens (its own effect is gated on `open`), so
// mounting it idle here is free.
//
// ON A SELF-MANAGED INSTANCE THERE IS NO SHEET (#6939). It has no Pro plan and no Stripe, and the
// sheet sells the hosted service's. So the sheet is not mounted there, and `openUpgrade()` takes the
// person to the License page instead: the instance license is the only thing that unlocks a gated
// feature there. Every caller of `openUpgrade` gets that answer without knowing the deployment.

import { useRouter } from "next/navigation";
import { createContext, useContext, useMemo, useState } from "react";
import { UpgradeOrgSheet } from "@/components/org/upgrade-org-sheet";
import { globalHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";

interface UpgradeSheetContextValue {
	/** Open the Pro upgrade sheet for the active organization; on a self-managed instance, go to License. */
	openUpgrade: () => void;
}

const UpgradeSheetContext = createContext<UpgradeSheetContextValue | null>(null);

/**
 * Mounts the shared upgrade sheet for the org shell. `selfManaged` is the `[org]` layout's reading of
 * the instance edition: on a self-managed instance no sheet is mounted and `openUpgrade` navigates to
 * the License page.
 */
export function UpgradeSheetProvider({ children, selfManaged }: { children: React.ReactNode; selfManaged: boolean }) {
	const [open, setOpen] = useState(false);
	const orgSlug = useActiveOrgSlug();
	const router = useRouter();
	const value = useMemo<UpgradeSheetContextValue>(
		() => ({
			openUpgrade: selfManaged ? () => router.push(globalHref(orgSlug, "settings/license")) : () => setOpen(true),
		}),
		[selfManaged, router, orgSlug],
	);
	return (
		<UpgradeSheetContext.Provider value={value}>
			{children}
			{selfManaged ? null : <UpgradeOrgSheet open={open} onOpenChange={setOpen} orgSlug={orgSlug} />}
		</UpgradeSheetContext.Provider>
	);
}

/** Open the shared Pro upgrade sheet. Must be used within an <UpgradeSheetProvider>. */
export function useUpgradeSheet(): UpgradeSheetContextValue {
	const ctx = useContext(UpgradeSheetContext);
	if (!ctx) {
		throw new Error("useUpgradeSheet must be used within an UpgradeSheetProvider");
	}
	return ctx;
}
