"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHICH PROVIDER'S DOMAIN TO VERIFY, asked from outside the provider table. The Enforcement section
// says "Verify acme.example on okta first. Verify the domain" when no provider is verified yet (#8650).
// That link used to select the provider in the rail and scroll to its verification card; with the
// providers in a table (org settings design 2026-12-31, Δ1) verification is a modal the table owns,
// so the link asks the table to open it for that provider. In-memory only: a reload does not reopen it.

import { create } from "zustand";

/** The request: the provider row id whose Verify domain modal should open, or null. */
interface VerifyTarget {
	id: string | null;
	/** Asks the provider table to open Verify domain for row `id`. */
	request: (id: string) => void;
	/** The table took the request (or the modal closed). */
	clear: () => void;
}

/** The one pending "verify this provider's domain" request on the SSO page. */
export const useSsoVerifyTarget = create<VerifyTarget>((set) => ({
	id: null,
	request: (id) => set({ id }),
	clear: () => set({ id: null }),
}));
