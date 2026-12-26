// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { AuthShell } from "@/components/auth/auth-shell";
import { RedeemTypedCodeSkeleton } from "@/components/gifts/redeem/redeem-skeleton";

/**
 * /redeem while the server decides the page exists (a hosted deployment): the typed-code form's
 * shape in the same shell, so the form does not move when it arrives.
 */
export default function RedeemLoading() {
	return (
		<AuthShell>
			<RedeemTypedCodeSkeleton />
		</AuthShell>
	);
}
