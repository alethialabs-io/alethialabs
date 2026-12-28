// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from "zustand";

/** Whether the topbar's "Download alethia CLI" popover is open. */
interface CliInstallStore {
	open: boolean;
	/** Opens or closes the popover. */
	setOpen: (open: boolean) => void;
}

/**
 * The CLI install popover's open state, shared so something other than its own trigger can open it:
 * the setup guide's "Install the CLI" step opens the same popover rather than a second copy of the
 * install commands. Never persisted.
 */
export const useCliInstallStore = create<CliInstallStore>((set) => ({
	open: false,
	setOpen: (open) => set({ open }),
}));
