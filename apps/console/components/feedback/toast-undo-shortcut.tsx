// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { notify, useUndoAvailable } from "@repo/ui/notify";
import { SHORTCUT_TOAST_UNDO } from "@/lib/shortcuts/registry";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";

/**
 * ⌘Z / Ctrl+Z undoes the newest removal a toast offers to undo (SPEC §6 a11y 6), through the shortcut
 * registry rather than a second key listener. Bound only while an Undo toast is on screen, so the
 * chord is otherwise left alone. Mounted once, beside the toast host.
 */
export function ToastUndoShortcut() {
	const available = useUndoAvailable();
	useShortcut(SHORTCUT_TOAST_UNDO, () => void notify.undoLatest(), { enabled: available });
	return null;
}
