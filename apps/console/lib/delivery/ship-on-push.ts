// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Ship on push: the second consumer of the GitHub `push` event, beside the re-scan.
//
// The dispatcher keeps ONE handler per event, so this is not registered with it. The combined `push`
// handler in lib/git/rescan/webhook.ts calls it for every delivery, after the re-scan, and runs it even
// when the re-scan threw. A throw here records the delivery `failed`, exactly as a re-scan throw does,
// so a redelivery runs BOTH consumers again: whatever this does must be safe to repeat for one delivery.
//
// Today it does nothing. The beta seams change (#10663) put it here so the ship-on-push lane owns
// lib/delivery/** alone and never edits the shared webhook file; that lane fills this body.

import type { WebhookContext } from "@/lib/git/webhooks/dispatch";

/** Handles one verified `push` delivery for shipping. A no-op until the ship-on-push lane fills it. */
export async function shipOnPush(_ctx: WebhookContext): Promise<void> {}
