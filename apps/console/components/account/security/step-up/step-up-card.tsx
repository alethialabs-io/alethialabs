"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE CARD OF THE SIGN-IN POLICY'S STEP-UP SCREENS (EDN-E9-UI, #8656): `/step-up/second-factor`,
// `/step-up/enrol` and `/step-up/reauthenticate`. They sit in AuthShell, outside the console shell, in
// the layout E5-UI shipped for `/step-up/sso` (#8886): "Signed in as … · Sign out" in AuthShell's
// header (Q13), the organization as the eyebrow, one display heading, the gate's own sentence, and
// the way out at the foot — the personal organization, which no policy gates (Q5).
//
// The heading is the screens' one `<h1>` (apps/console/shared-surface-allowlist.yaml records why a
// step-up screen keeps one: nothing else on screen says what it asks of you).

import { Skeleton } from "@repo/ui/skeleton";
import Link from "next/link";
import type { ReactNode } from "react";
import { AuthCard, AuthShell } from "@/components/auth/auth-shell";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";

/** The props of {@link StepUpCard}. */
export interface StepUpCardProps {
	/** The organization whose sign-in policy asks. */
	orgName: string;
	/** The heading: what the screen asks of you. */
	title: string;
	/** The gate's sentence, as it is. */
	message: string;
	/** The personal organization, which no sign-in policy gates. */
	personalHref: string;
	children: ReactNode;
}

/** A step-up screen's card: eyebrow, heading, the gate's sentence, the body, and the way out. */
export function StepUpCard({ orgName, title, message, personalHref, children }: StepUpCardProps) {
	return (
		<AuthCard>
			<div className="mb-6 flex flex-col gap-2.5">
				<p className="vx-eyebrow">Sign-in policy · {orgName}</p>
				<StepUpHeading>{title}</StepUpHeading>
				<p className="text-ui-lg leading-[1.55] text-text-secondary">{message}</p>
			</div>
			{children}
			<div className="mt-6 border-t border-border pt-5 text-ui-sm">
				<Link href={personalHref} className="text-text-primary underline underline-offset-2">
					Go to your personal organization
				</Link>
			</div>
		</AuthCard>
	);
}

/** The screens' one heading, in the sign-in screens' display type. */
export function StepUpHeading({ children }: { children: ReactNode }) {
	return (
		<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
			{children}
		</h1>
	);
}

/**
 * A step-up screen while the server reads the session and the organization: the shell and the card's
 * own shape, so the answered screen does not move when it arrives. A known layout, so a skeleton,
 * not the mark loader.
 */
export function StepUpLoading() {
	return (
		<AuthShell>
			<AuthCard>
				<SkeletonRoot>
					<div className="mb-6 flex flex-col gap-2.5">
						<Skeleton className="h-3 w-32" />
						<Skeleton className="h-9 w-56 max-w-full" />
						<Skeleton className="h-5 w-full" />
					</div>
					<div className="space-y-3">
						<Skeleton className="h-10 w-full" />
						<Skeleton className="h-10 w-full" />
					</div>
					<div className="mt-6 border-t border-border pt-5">
						<Skeleton className="h-4 w-48" />
					</div>
				</SkeletonRoot>
			</AuthCard>
		</AuthShell>
	);
}
