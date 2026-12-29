"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SIGN IN AGAIN (approvals final design 2026-12-26 §4–§5). Deciding — approve AND deny — needs a
// console sign-in from the last 24 hours; the server refuses anything older (lib/approvals/decide.ts,
// lib/approvals/access-change/decide.ts). Two ways the person meets that:
//
//   · KNOWN BEFORE THE CLICK. The read carries `sessionFreshUntil` (when this sign-in stops being fresh
//     enough). The decision compares it with the seconds clock, so the footer flips live when the time
//     passes: one callout ("Your sign-in is from …") and ONE button. Deny is not offered and then
//     refused, because the server refuses it too.
//   · REFUSED AT THE CLICK (clock skew, or the sign-in aged between read and click). A dialog says
//     nothing was decided and offers the same one way out. A typed denial reason is kept as a draft
//     keyed by the request's id, and is back in the field after signing in.
//
// Coming back, the request says so once: "Signed in again. You're back on the same request." — the
// page's one toast; everything else confirms in place.

import { formatDate } from "@repo/format";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@repo/ui/alert-dialog";
import { Button } from "@repo/ui/button";
import { notify } from "@repo/ui/notify";
import { cn } from "@repo/ui/utils";
import { LogIn } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { useSecondsClock } from "@/components/jobs/columns";
import { dateLocaleFor } from "@/i18n/locales";
import { DECIDER_SESSION_MAX_AGE_MS } from "@/lib/approvals/session-age";
import { authClient } from "@/lib/auth/client";
import { signInHref } from "@/lib/auth/sign-in-href";
import { useDisplayZone } from "@/components/time/relative-time";

/** The sessionStorage key of a request's kept denial reason. */
const draftKey = (id: string) => `alethia.approvals.deny-draft.${id}`;

/** The sessionStorage key naming the request a person left to sign in again from. */
const RETURN_KEY = "alethia.approvals.reauth-return";

/** sessionStorage, or null where there is none (the server render, a locked-down browser). */
function storage(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.sessionStorage;
	} catch {
		return null;
	}
}

/**
 * Signs the person out and sends them to sign in, coming back to this same URL. `requestId` marks
 * where they left from (for the one "Signed in again" toast); `draft` is a typed denial reason to keep.
 */
export async function signInAgain(requestId?: string, draft?: string | null): Promise<void> {
	const store = storage();
	if (store && requestId) {
		store.setItem(RETURN_KEY, requestId);
		if (draft?.trim()) store.setItem(draftKey(requestId), draft);
	}
	const here = `${window.location.pathname}${window.location.search}`;
	try {
		await authClient.signOut();
	} finally {
		window.location.assign(signInHref(here));
	}
}

/** No-op subscription: the draft changes only through this module, which re-renders by its own state. */
function subscribeNothing(): () => void {
	return () => {};
}

/**
 * The denial reason kept for request `id` across a sign-in, or null. Read after hydration
 * (`useSyncExternalStore` with a null server snapshot), so the server and the first client render agree.
 */
export function useDenyDraft(id: string): { draft: string | null; clear: () => void } {
	const [cleared, setCleared] = useState(false);
	const stored = useSyncExternalStore(
		subscribeNothing,
		() => storage()?.getItem(draftKey(id)) ?? null,
		() => null,
	);
	return {
		draft: cleared ? null : stored,
		clear: () => {
			storage()?.removeItem(draftKey(id));
			setCleared(true);
		},
	};
}

/**
 * Says once, on the request a person signed in again from, that they are back. Fires only when the
 * mark names this request and the sign-in is now fresh; the mark is then dropped.
 */
export function useReauthReturn(id: string, freshUntil: string | null | undefined): void {
	const t = useTranslations("approvals.reauth");
	useEffect(() => {
		const store = storage();
		if (!store || store.getItem(RETURN_KEY) !== id) return;
		if (!freshUntil || Date.parse(freshUntil) <= Date.now()) return;
		store.removeItem(RETURN_KEY);
		notify.done(t("back"), { subject: `approvals:reauth:${id}` });
	}, [id, freshUntil, t]);
}

/** Whether the person's sign-in is too old to decide, read live; and when they signed in. */
export function useSignInAge(freshUntil: string | null | undefined): { stale: boolean; signedInAt: string | null } {
	const now = useSecondsClock();
	if (!freshUntil) return { stale: false, signedInAt: null };
	const until = Date.parse(freshUntil);
	const signedInAt = new Date(until - DECIDER_SESSION_MAX_AGE_MS).toISOString();
	return { stale: now !== null && now >= until, signedInAt };
}

/** The footer when the sign-in is too old, known before the click: why, and one button. */
export function ReauthCallout({
	signedInAt,
	onSignIn,
	stacked = false,
	timeLeft,
}: {
	signedInAt: string | null;
	onSignIn: () => void;
	stacked?: boolean;
	/** What is left of the request's window, kept at the start of the footer row as the decision bar keeps it (fidelity audit APR-12). */
	timeLeft?: ReactNode;
}) {
	const t = useTranslations("approvals.reauth");
	const dateLocale = dateLocaleFor(useLocale());
	const zone = useDisplayZone();
	const [leaving, setLeaving] = useState(false);
	return (
		<div className="space-y-3" data-decision="needs-reauth">
			<Alert>
				<LogIn aria-hidden />
				<AlertTitle>{t("title")}</AlertTitle>
				<AlertDescription>
					{signedInAt ? t("bodyAt", { at: formatDate(signedInAt, "datetime", zone, dateLocale) }) : t("body")}
				</AlertDescription>
			</Alert>
			<div className={cn("flex gap-2", stacked ? "flex-col" : "items-center")}>
				{stacked ? timeLeft : <span className="mr-auto">{timeLeft}</span>}
				<Button
					size="lg"
					className={cn(stacked && "w-full")}
					pending={leaving}
					onClick={() => {
						setLeaving(true);
						onSignIn();
					}}
				>
					<LogIn aria-hidden />
					{t("signIn")}
				</Button>
			</div>
		</div>
	);
}

/** The refusal at the click: nothing was decided; sign in and come straight back, or not now. */
export function ReauthRefusedDialog({ open, onOpenChange, onSignIn }: { open: boolean; onOpenChange: (open: boolean) => void; onSignIn: () => void }) {
	const t = useTranslations("approvals.reauth");
	const [leaving, setLeaving] = useState(false);
	return (
		<AlertDialog open={open} onOpenChange={(next) => (leaving ? undefined : onOpenChange(next))}>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>{t("refusedTitle")}</AlertDialogTitle>
					<AlertDialogDescription>{t("refusedBody")}</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel disabled={leaving}>{t("notNow")}</AlertDialogCancel>
					<Button
						autoFocus
						pending={leaving}
						onClick={() => {
							setLeaving(true);
							onSignIn();
						}}
					>
						{t("signIn")}
					</Button>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
