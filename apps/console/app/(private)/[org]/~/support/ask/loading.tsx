// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { SupportAskSkeleton } from "@/components/support/ask/support-ask-skeleton";
import { SHELL_VIEWPORT } from "@/components/shell/shell-metrics";

/**
 * The page's frame, as `page.tsx` draws it: the full-height column that bleeds to the shell's edge
 * (the negative margins undo the shell's padding, breakpoint for breakpoint).
 */
const ASK_FRAME = `flex ${SHELL_VIEWPORT} -m-4 flex-col sm:-m-6 lg:-m-8 xl:-m-10`;

/**
 * The Ask-AI route's loading state: the empty conversation the page opens on (G-18), drawn by
 * `SupportAskSkeleton` inside the page's full-height column. The chat draws the same skeleton
 * until it has hydrated and read the conversation the tab kept.
 */
export default function SupportAskLoading() {
	return <SupportAskSkeleton className={ASK_FRAME} />;
}
