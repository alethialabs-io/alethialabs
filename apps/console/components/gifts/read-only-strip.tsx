"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The per-page read-only strip after a gifted plan ended (#8089, gift-design SPEC §4, prototype
// states e-ro-runners, e-ro-owner and e-ro-members). It sits at the top of a page whose Pro feature
// is now over Hobby's limit and says what still works. `Restore Pro` opens Billing with the plan
// sheet, for a viewer with the billing permission; anyone else sees no button. Whether to show it is
// the server's answer (lib/gifts/lapse.ts), handed to the page.

import { AlethiaMark } from "@repo/brand/lockup";
import { Button } from "@repo/ui/button";
import { globalHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { useNoticeCopy } from "./banners/gift-notice-copy";

/** The strip: the mark, `Read-only on Hobby · {body}`, and `Restore Pro` when the viewer may. */
export function ReadOnlyStrip({ body, canRestore }: { body: string; canRestore: boolean }) {
	const words = useNoticeCopy();
	const orgSlug = useActiveOrgSlug();
	return (
		<div
			role="status"
			aria-label={words.readOnlyTitle}
			data-slot="read-only-strip"
			className="flex flex-wrap items-center gap-3 rounded-md border border-border-strong bg-surface-sunken px-3.5 py-3 text-ui-md"
		>
			<AlethiaMark size={18} aria-hidden className="shrink-0 text-text-primary" />
			<p className="min-w-0 flex-[1_1_260px] text-text-secondary">
				<b className="font-semibold text-text-primary">{words.readOnlyTitle}</b> · {body}
			</p>
			{canRestore ? (
				<Button size="sm" nativeButton={false} render={<a href={`${globalHref(orgSlug, "settings/billing")}?keep=pro`} />}>
					{words.restorePro}
				</Button>
			) : null}
		</div>
	);
}
