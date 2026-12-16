// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import dynamic from "next/dynamic";
import { type ComponentProps, useState } from "react";
import type { AccountSettingsDialog } from "./account-settings-dialog";
import type { FeedbackDialog } from "./feedback-dialog";

// The shell's dialogs, fetched the first time they open rather than with every page (#9475).
//
// The shell mounts these on every signed-in page, closed, and a closed dialog renders nothing — but
// a static import still put each one's whole tree into the page's first-load JS: the account
// dialog's sign-in security (passkeys, TOTP and its QR encoder, recovery codes) and the feedback
// form. Each wrapper below renders nothing until its `open` first turns true, then mounts the real
// dialog and KEEPS it mounted, so closing animates and a reopened dialog keeps its state exactly as
// an always-mounted one did. The only difference is the first open, which waits for the chunk.

/**
 * True from the first render at which `open` is true, for the rest of the component's life. Derived
 * during render (React's "storing information from previous renders" pattern), so the dialog mounts
 * in the same commit that opens it.
 */
export function useOpenedOnce(open: boolean): boolean {
	const [opened, setOpened] = useState(open);
	if (open && !opened) setOpened(true);
	return opened || open;
}

const AccountSettingsDialogChunk = dynamic(
	() => import("./account-settings-dialog").then((m) => m.AccountSettingsDialog),
	{ ssr: false },
);

const FeedbackDialogChunk = dynamic(() => import("./feedback-dialog").then((m) => m.FeedbackDialog), {
	ssr: false,
});

/** `AccountSettingsDialog`, loaded on its first open. */
export function LazyAccountSettingsDialog(props: ComponentProps<typeof AccountSettingsDialog>) {
	const opened = useOpenedOnce(props.open);
	return opened ? <AccountSettingsDialogChunk {...props} /> : null;
}

/** `FeedbackDialog`, loaded on its first open. */
export function LazyFeedbackDialog(props: ComponentProps<typeof FeedbackDialog>) {
	const opened = useOpenedOnce(props.open);
	return opened ? <FeedbackDialogChunk {...props} /> : null;
}
