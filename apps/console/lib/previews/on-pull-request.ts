// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Previews: the second consumer of the GitHub `pull_request` event, beside the pull-request loop.
//
// The dispatcher keeps ONE handler per event, so this is not registered with it — a preview handler
// registered beside lib/git/pr-loop/webhook.ts would silently replace the PR loop. The combined
// `pull_request` handler there calls it for every delivery, after the loop, and runs it even when the
// loop threw. A throw here records the delivery `failed`, exactly as a loop throw does, so a
// redelivery runs BOTH consumers again: whatever this does must be safe to repeat for one delivery.
//
// Today it does nothing. The beta seams change (#10663) put it here so the preview lane owns
// lib/previews/** alone and never edits the shared webhook file; that lane fills this body.

import type { WebhookContext } from "@/lib/git/webhooks/dispatch";

/** Handles one verified `pull_request` delivery for previews. A no-op until the preview lane fills it. */
export async function previewOnPullRequest(_ctx: WebhookContext): Promise<void> {}
