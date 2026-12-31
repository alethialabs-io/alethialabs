// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one switch that decides whether the console offers pull-request preview environments.
//
// It is OFF because nothing a deploy runs would honour the page: the preview ApplicationSet renderer
// (`packages/core/argocd/applicationset_preview.go`) has no caller, and the `pull_request` consumer
// (`lib/previews/on-pull-request.ts`) is an empty body. A settings page that saves a preview policy
// nobody reads is a control that lies, so the Settings nav, the command palette and the route all
// read this and the page is hidden — not removed: the form, its RPC and its tests stay, so the lane
// that wires the renderer into deploy turns the page back on by returning true here.

/** Whether Settings › Preview environments is offered. False until a deploy renders previews. */
export function previewsOffered(): boolean {
	return false;
}
