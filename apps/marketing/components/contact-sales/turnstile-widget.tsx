"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Cloudflare Turnstile widget on the contact-sales form. The same approach as the console's sign-in
// challenge (apps/console/components/auth/auth-form.tsx `SignupChallenge`): the explicit-render script
// is loaded once per page, the widget reports its token or null, and a token is single-use, so the
// parent remounts this (a new `key`) after every send to get a fresh one.

import { useEffect, useRef } from "react";
import { CONTACT_SALES_CHALLENGE_ACTION } from "@/lib/contact-sales/intake";

/** Turnstile's explicit-render script. */
const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** The slice of the Turnstile browser API the widget uses. */
interface TurnstileApi {
	render: (
		el: HTMLElement,
		opts: {
			sitekey: string;
			action: string;
			appearance: "always" | "execute" | "interaction-only";
			theme: "auto" | "light" | "dark";
			callback: (token: string) => void;
			"expired-callback": () => void;
			"error-callback": () => void;
		},
	) => string | undefined;
	remove: (widgetId: string) => void;
}

/** Narrows an unknown value to the Turnstile API by the two methods the widget calls. */
function isTurnstileApi(v: unknown): v is TurnstileApi {
	return (
		typeof v === "object" &&
		v !== null &&
		"render" in v &&
		typeof v.render === "function" &&
		"remove" in v &&
		typeof v.remove === "function"
	);
}

/** The Turnstile API the script installed on `window`, or null before it has loaded. */
function turnstileApi(): TurnstileApi | null {
	const api: unknown = Reflect.get(window, "turnstile");
	return isTurnstileApi(api) ? api : null;
}

let turnstileLoad: Promise<TurnstileApi> | null = null;

/** Loads the Turnstile script once per page and resolves with its API. */
function loadTurnstile(): Promise<TurnstileApi> {
	const ready = turnstileApi();
	if (ready) return Promise.resolve(ready);
	turnstileLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = TURNSTILE_SCRIPT_SRC;
		script.async = true;
		script.onload = () => {
			const api = turnstileApi();
			if (api) resolve(api);
			else reject(new Error("challenge unavailable"));
		};
		script.onerror = () => {
			turnstileLoad = null;
			reject(new Error("challenge unavailable"));
		};
		document.head.appendChild(script);
	});
	return turnstileLoad;
}

/** Props for {@link TurnstileWidget}. */
export interface TurnstileWidgetProps {
	siteKey: string;
	/** `always` shows the box (the form, as designed); `interaction-only` stays hidden unless a click is needed. */
	appearance?: "always" | "interaction-only";
	/** The current token, or null when it expired or the widget failed. */
	onToken: (token: string | null) => void;
	/** The script could not load (an extension or a network blocking it). */
	onUnavailable: () => void;
}

/** Renders a Turnstile widget minted for the `contact-sales` action and reports its token. */
export function TurnstileWidget({ siteKey, appearance = "always", onToken, onUnavailable }: TurnstileWidgetProps) {
	const el = useRef<HTMLDivElement>(null);
	// The callbacks change identity every render; the widget must not be re-rendered for that.
	const handlers = useRef({ onToken, onUnavailable });
	useEffect(() => {
		handlers.current = { onToken, onUnavailable };
	});

	useEffect(() => {
		let cancelled = false;
		let widgetId: string | undefined;
		loadTurnstile()
			.then((api) => {
				if (cancelled || !el.current) return;
				widgetId = api.render(el.current, {
					sitekey: siteKey,
					action: CONTACT_SALES_CHALLENGE_ACTION,
					appearance,
					theme: "auto",
					callback: (token) => handlers.current.onToken(token),
					"expired-callback": () => handlers.current.onToken(null),
					"error-callback": () => handlers.current.onToken(null),
				});
			})
			.catch(() => {
				if (!cancelled) handlers.current.onUnavailable();
			});
		return () => {
			cancelled = true;
			if (widgetId) turnstileApi()?.remove(widgetId);
		};
	}, [siteKey, appearance]);

	return <div ref={el} style={{ minHeight: appearance === "always" ? 65 : 0 }} />;
}
