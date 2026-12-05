// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Skeleton } from "@repo/ui/skeleton";
import { AuthCard, AuthShell } from "@/components/auth/auth-shell";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";

/**
 * /step-up/sso while the server reads the session and the organization: the shell, and the card's
 * own shape — eyebrow, heading, one line of copy, the provider button and the way out — so the
 * answered screen does not move when it arrives. A known layout, so a skeleton, not the mark loader.
 * Synchronous, as every `loading.tsx` must be.
 */
export default function StepUpSsoLoading() {
	return (
		<AuthShell>
			<AuthCard>
				<SkeletonRoot>
					<div className="mb-6 flex flex-col gap-2.5">
						<Skeleton className="h-3 w-24" />
						<Skeleton className="h-9 w-64 max-w-full" />
						<Skeleton className="h-5 w-full" />
					</div>
					<div className="space-y-3">
						<Skeleton className="h-11 w-full" />
						<Skeleton className="h-4 w-48" />
					</div>
					<div className="mt-6 space-y-2 border-t border-border pt-5">
						<Skeleton className="h-4 w-full" />
						<Skeleton className="h-4 w-40" />
					</div>
				</SkeletonRoot>
			</AuthCard>
		</AuthShell>
	);
}
