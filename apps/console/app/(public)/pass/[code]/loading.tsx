// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { AuthShell } from "@/components/auth/auth-shell";
import { RedeemLinkSkeleton } from "@/components/gifts/redeem/redeem-skeleton";

/**
 * /pass/[code] while the server reads the guest pass, the session and the visitor's organizations:
 * the landing's shape in the same wide shell, so the answered screen does not move when it arrives.
 */
export default function PassLoading() {
	return (
		<AuthShell cardWidth="wide">
			<RedeemLinkSkeleton />
		</AuthShell>
	);
}
