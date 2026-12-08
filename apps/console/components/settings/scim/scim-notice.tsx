"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SCIM section's notes (EDN-E7-UI, #8652): the just-in-time note, the expiry banners, the
// rotation hint and the lapsed-plan note. One shape on @repo/ui's Alert, with the role each one
// needs: a note is `note`, a state that changed is `status` (announced politely), and a connection
// that stopped provisioning is `alert`.

import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { CircleAlert, Info } from "lucide-react";
import type { ReactNode } from "react";

/** The props of {@link ScimNotice}. */
export interface ScimNoticeProps {
	/** `alert` for a stop, `status` for a change worth hearing, `note` for an explanation. */
	tone: "alert" | "status" | "note";
	title: string;
	body: ReactNode;
	/** Buttons under the text. */
	children?: ReactNode;
}

/** One note of the SCIM section. */
export function ScimNotice({ tone, title, body, children }: ScimNoticeProps) {
	return (
		<Alert role={tone} variant={tone === "alert" ? "destructive" : "default"} data-slot="scim-notice" data-tone={tone}>
			{tone === "alert" ? <CircleAlert aria-hidden /> : <Info aria-hidden />}
			<AlertTitle className="line-clamp-none">{title}</AlertTitle>
			<AlertDescription>
				<p>{body}</p>
				{children ? <div className="mt-2 flex flex-wrap gap-2">{children}</div> : null}
			</AlertDescription>
		</Alert>
	);
}
