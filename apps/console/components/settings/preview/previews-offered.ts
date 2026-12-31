// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one switch that decides whether the console offers pull-request preview environments.
//
// It is OFF because nothing a deploy runs would honour the page: the preview ApplicationSet renderer
// (`packages/core/argocd/applicationset_preview.go`) has no caller, and the `pull_request` consumer
// (`lib/previews/on-pull-request.ts`) is an empty body. A settings page that saves a preview policy
// nobody reads is a control that lies, so the Settings nav, the command palette, the proxy and the
// route all read this and the page is hidden — not removed: the form, its RPC and its tests stay, so the lane
// that wires the renderer into deploy turns the page back on by returning true here.
//
// No imports: `proxy.ts` reads this file, and the proxy bundle carries what it imports.

/** Whether Settings › Preview environments is offered. False until a deploy renders previews. */
export function previewsOffered(): boolean {
	return false;
}

/** A project's Preview environments address: `/{org}/{project}/settings/preview`, and below it. */
const PREVIEW_SETTINGS_PATH = /^\/[^/]+\/(?!~(?:\/|$))[^/]+\/settings\/preview(?:\/|$)/;

/**
 * Whether `pathname` is the Preview environments page while it is not offered. The proxy answers
 * such an address with the app's generic not-found page and status 404, before any layout renders:
 * thrown from the page, the not-found would land in the PROJECT's boundary, which says "This project
 * doesn't exist" about a project that does, under a "Settings › Preview" breadcrumb (#10761 look).
 */
export function isUnofferedPreviewPath(pathname: string): boolean {
	return !previewsOffered() && PREVIEW_SETTINGS_PATH.test(pathname);
}
