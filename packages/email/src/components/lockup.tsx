// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Img } from "@react-email/components";

/**
 * The website's lockup, `[ Alethia · LABS ]`, as the PNG packages/brand renders from `AlethiaLockup`
 * (packages/brand/scripts/render-email-lockup.mjs → packages/assets/static/brand/email/). Email
 * clients strip inline SVG and load no web fonts, so the email shows a picture of the real component
 * rather than a second drawing of it — which is what it used to do, and why the email's logo and the
 * website's came to differ. `scripts/check-brand-marks.mjs` (rule `email-mark`) fails on any other drawing of the mark in
 * an email template.
 *
 * `width`/`height` are the lockup's CSS size; the file is rendered at 3× for high-density screens.
 *
 * This module imports nothing but @react-email, so a sender outside Next (the web repo's release
 * workflow) can render it; the console passes its own origin (`emailAssetOrigin()` in ./asset-origin).
 */
export const EMAIL_LOCKUP = { path: "/brand/email/alethia-lockup.png", width: 107, height: 23 } as const;

/** alethialabs.io serves the lockup (`/brand/email/alethia-lockup.png`) when the sender names no origin of its own. console.alethialabs.io does not resolve. */
export const DEFAULT_EMAIL_ASSET_ORIGIN = "https://alethialabs.io";

/** The lockup image, at `scale` of its natural size (the header uses 1, the footer less). */
export function EmailLockup({ scale = 1, origin = DEFAULT_EMAIL_ASSET_ORIGIN }: { scale?: number; origin?: string }) {
	return (
		<Img
			src={`${origin}${EMAIL_LOCKUP.path}`}
			alt="Alethia Labs"
			width={Math.round(EMAIL_LOCKUP.width * scale)}
			height={Math.round(EMAIL_LOCKUP.height * scale)}
			style={{ display: "inline-block", border: 0, outline: "none", verticalAlign: "middle" }}
		/>
	);
}
