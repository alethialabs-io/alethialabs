// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one switch that decides whether the console offers pull-request preview environments.
//
// It is OFF because nothing a deploy runs would honour the page: the preview ApplicationSet renderer
// (`packages/core/argocd/applicationset_preview.go`) has no caller, and the `pull_request` consumer
// (`lib/previews/on-pull-request.ts`) is an empty body. A settings page that saves a preview policy
// nobody reads is a control that lies, so the Settings nav, the command palette, the breadcrumb and
// the route all read this and the page is hidden — not removed: the form, its RPC and its tests stay, so the lane
// that wires the renderer into deploy turns the page back on by returning true here.
//
// No imports: the breadcrumb trail (`components/shell/breadcrumb-trail.ts`) is a pure module that
// reads this, and it stays one.

/** Whether Settings › Preview environments is offered. False until a deploy renders previews. */
export function previewsOffered(): boolean {
	return false;
}

/** A project's Preview environments address: `/{org}/{project}/settings/preview`, and below it. */
const PREVIEW_SETTINGS_PATH = /^\/[^/]+\/(?!~(?:\/|$))[^/]+\/settings\/preview(?:\/|$)/;

/**
 * Whether `pathname` is the Preview environments page while it is not offered. The route answers
 * such an address with the generic "no page at this address" (its own `not-found.tsx`), and the
 * breadcrumb names no "Preview" crumb for it (#10761 look: the project's 404, "This project doesn't
 * exist", rendered under "Settings › Preview" for a project that does).
 */
export function isUnofferedPreviewPath(pathname: string): boolean {
	return !previewsOffered() && PREVIEW_SETTINGS_PATH.test(pathname);
}
