// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Skeleton } from "@repo/ui/skeleton";
import { AuthCard, AuthShell } from "@/components/auth/auth-shell";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";

/**
 * /onboarding while the server decides where setup stands: the card's own shape — the name label and
 * field, the address line, the terms line and the button — in the same card, so the answered page
 * does not move when it arrives. Synchronous, as every `loading.tsx` must be.
 */
export default function OnboardingLoading() {
	return (
		<AuthShell>
			<AuthCard>
				<SkeletonRoot className="flex flex-col gap-5">
					<div className="flex flex-col gap-1.5">
						<Skeleton className="h-3.5 w-40" />
						<Skeleton className="h-9 w-full rounded-md" />
					</div>
					<Skeleton className="h-3 w-52" />
					<Skeleton className="h-3 w-64" />
					<Skeleton className="h-9 w-full rounded-md" />
				</SkeletonRoot>
			</AuthCard>
		</AuthShell>
	);
}
