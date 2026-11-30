"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The engine's two links to the page around it: the App Router, behind `WizardLocation`, and
// the signed-in viewer. This is the only file in `lib/wizard/` that imports `next/navigation`,
// which is what keeps the engine a file move away from a package.
//
// Two locations. `useWizardEnvironment` moves through the router, so a step change re-renders the
// page's server components — right for a console page whose server half reads the step. The
// SHALLOW one (`useShallowWizardLocation`) writes the address bar with `history.pushState` and
// `replaceState`, which the App Router observes without fetching anything: for a page whose server
// half has nothing to say per step, such as sign-in, where a round trip per step would only be a
// delay. Back and Forward work the same for both.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useSyncExternalStore } from "react";
import { useViewer } from "@/components/providers/viewer-provider";
import {
	hrefWithParamPatch,
	isWizardOpenInUrl,
	STEP_PARAM,
	WIZARD_PARAM,
} from "@/lib/query/view-url-params";
import type { WizardEnvironment, WizardLocation } from "@/lib/wizard/types";

/** Whether an overlay wizard is open, and how to open or close it. */
export interface WizardOpener {
	readonly open: boolean;
	readonly setOpen: (open: boolean) => void;
}

/**
 * The environment of a wizard on a console page: the URL through the App Router, and the viewer.
 * Step changes keep the scroll position; a param the patch does not name is left as it is.
 */
export function useWizardEnvironment(): WizardEnvironment {
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const { viewer, isPending } = useViewer();
	const search = searchParams.toString();
	const location: WizardLocation = {
		read: (name) => searchParams.get(name),
		push: (patch) => router.push(hrefWithParamPatch(pathname, search, patch), { scroll: false }),
		replace: (patch) =>
			router.replace(hrefWithParamPatch(pathname, search, patch), { scroll: false }),
		leave: (path) => router.replace(path),
	};
	return { location, viewerId: viewer !== null ? viewer.id : isPending ? undefined : null };
}

/** The event the shallow location fires after it writes the address bar, so its readers re-render. */
const SHALLOW_WRITE_EVENT = "alethia:wizard-location";

/** Calls `onChange` whenever the address bar's query may have changed: a write here, or Back/Forward. */
function subscribeToSearch(onChange: () => void): () => void {
	window.addEventListener("popstate", onChange);
	window.addEventListener(SHALLOW_WRITE_EVENT, onChange);
	return () => {
		window.removeEventListener("popstate", onChange);
		window.removeEventListener(SHALLOW_WRITE_EVENT, onChange);
	};
}

/** The address bar's query, without the leading `?`. */
function browserSearch(): string {
	return window.location.search.replace(/^\?/, "");
}

/** Writes `patch` into the address bar: a new history entry for `push`, none for `replace`. */
function writeSearch(mode: "push" | "replace", patch: Readonly<Record<string, string | null>>): void {
	const href = hrefWithParamPatch(window.location.pathname, browserSearch(), patch);
	if (mode === "push") window.history.pushState(null, "", href);
	else window.history.replaceState(null, "", href);
	window.dispatchEvent(new Event(SHALLOW_WRITE_EVENT));
}

/**
 * A location that moves between steps without a navigation: it reads and writes the address bar
 * directly (see the header). On the server, and while hydrating, it reads the request's query, so
 * the first render matches the server's HTML. Leaving the wizard is still a router navigation.
 */
export function useShallowWizardLocation(): WizardLocation {
	const router = useRouter();
	const serverSearch = useSearchParams().toString();
	const search = useSyncExternalStore(subscribeToSearch, browserSearch, () => serverSearch);
	const params = new URLSearchParams(search);
	return {
		read: (name) => params.get(name),
		push: (patch) => writeSearch("push", patch),
		replace: (patch) => writeSearch("replace", patch),
		leave: (path) => router.replace(path),
	};
}

/**
 * The open state of overlay wizard `id`, derived from `?wizard=`. Opening and closing are the
 * user's intent, so each is a history entry: Back closes what a click opened.
 */
export function wizardOpener(location: WizardLocation, id: string): WizardOpener {
	const open = isWizardOpenInUrl({ get: (name) => location.read(name) }, id);
	return {
		open,
		setOpen: (next) => {
			if (next === open) return;
			location.push(next ? { [WIZARD_PARAM]: id } : { [WIZARD_PARAM]: null, [STEP_PARAM]: null });
		},
	};
}

/** The open state of overlay wizard `id` on a console page. */
export function useWizardOpener(id: string): WizardOpener {
	return wizardOpener(useWizardEnvironment().location, id);
}
