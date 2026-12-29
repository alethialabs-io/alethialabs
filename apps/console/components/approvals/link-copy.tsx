"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Copy link, confirmed in place (approvals final design 2026-12-26 §5): the button turns into a check
// and "Copied" for 2 s, announced once, with no toast. `C` copies through the same handle, so the key
// and the click confirm the same way.

import { Button } from "@repo/ui/button";
import { copyText } from "@repo/ui/copy-text";
import { Check, Link2, Maximize2, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type Ref, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

/** What `C` calls. */
export interface LinkCopyHandle {
	copy: () => void;
}

/** How long the button says Copied (or that copying failed). */
const CONFIRM_MS = 2000;

/**
 * Copies `href` (a path; the origin is added in the browser) and says so on the button itself.
 * `variant="label"` is the "Copy link for a teammate" form; `variant="text"` is the full review's quiet
 * "Copy link" button (approvals mockup `.rv-meta`); the default is the header's icon.
 */
export function LinkCopy({
	href,
	handleRef,
	variant = "icon",
}: {
	href: string;
	handleRef?: Ref<LinkCopyHandle>;
	variant?: "icon" | "label" | "text";
}) {
	const t = useTranslations("approvals.copy");
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (timer.current) clearTimeout(timer.current);
	}, []);

	const copy = useCallback(() => {
		void copyText(new URL(href, window.location.origin).toString()).then((ok) => {
			setState(ok ? "copied" : "failed");
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => setState("idle"), CONFIRM_MS);
		});
	}, [href]);
	useImperativeHandle(handleRef, () => ({ copy }), [copy]);

	const icon = state === "copied" ? <Check aria-hidden /> : state === "failed" ? <X aria-hidden /> : <Link2 aria-hidden />;
	const said = state === "copied" ? t("copied") : state === "failed" ? t("failed") : null;
	return (
		<>
			{variant === "icon" ? (
				<Button variant="ghost" size="icon-sm" aria-label={said ?? t("copyLink")} onClick={copy} data-state={state}>
					{icon}
				</Button>
			) : variant === "text" ? (
				<Button variant="ghost" size="sm" onClick={copy} data-state={state}>
					{icon}
					{said ?? t("copyLink")}
				</Button>
			) : (
				<Button variant="outline" className="w-full" onClick={copy} data-state={state}>
					{icon}
					{said ?? t("forTeammate")}
				</Button>
			)}
			<span role="status" className="sr-only">
				{said}
			</span>
		</>
	);
}

/** "Full review" in the pane's header: the same request on its own page, for any request (§2). */
export function FullReviewLink({ href }: { href: string }) {
	const t = useTranslations("approvals.pane");
	return (
		<Button variant="ghost" size="sm" nativeButton={false} render={<Link href={href} />}>
			<Maximize2 aria-hidden />
			{t("fullReview")}
		</Button>
	);
}
