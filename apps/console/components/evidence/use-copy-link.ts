"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Copying a link to what is on screen, confirmed AT THE CONTROL (feedback SPEC row 4): the control's
// own label reads "Link copied" for two seconds, or says the copy did not happen for four, and no
// toast is raised. The caller renders `label(idle)` wherever its copy control is.

import { copyText } from "@repo/ui/copy-text";
import { useCallback, useEffect, useRef, useState } from "react";

/** Where the copy control is: not yet pressed, copied, or refused by the browser. */
export type CopyLinkState = "idle" | "copied" | "failed";

/** Copies a URL and holds the outcome long enough for the control to say it. */
export function useCopyLink(): { state: CopyLinkState; copy: (url: string) => void } {
	const [state, setState] = useState<CopyLinkState>("idle");
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);
	const copy = useCallback((url: string) => {
		void copyText(url).then((ok) => {
			setState(ok ? "copied" : "failed");
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => setState("idle"), ok ? 2000 : 4000);
		});
	}, []);
	return { state, copy };
}
