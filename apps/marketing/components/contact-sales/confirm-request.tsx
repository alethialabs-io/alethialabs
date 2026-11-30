"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The page the confirmation email's link opens (design c3), #8257. The token is in the URL fragment;
// the page reads it, takes it out of the address bar, and POSTs it to the console's confirm route.

import { useEffect, useRef, useState } from "react";
import { Button } from "@repo/ui/button";
import { MarkLoader } from "@repo/brand/loader";
import { disp } from "@repo/brand/site-primitives";
import {
	confirmContactSales,
	confirmCopy,
	tokenFromHash,
	type ConfirmCopy,
	type ConfirmOutcome,
} from "@/lib/contact-sales/confirm";

/** What the page shows: waiting for the answer, or the answer. */
type ConfirmView = { kind: "working" } | ConfirmOutcome;

/** What was sent, repeated so the person can trust it arrived. */
function Summary({ rows }: { rows: ConfirmCopy["summary"] }) {
	if (rows.length === 0) return null;
	return (
		<dl style={{ margin: 0, borderTop: "1px solid var(--border)" }}>
			{rows.map((r) => (
				<div key={r.label} style={{ display: "flex", gap: 16, padding: "12px 0", borderBottom: "1px solid var(--border)", fontSize: 14 }}>
					<dt style={{ flex: "0 0 84px", color: "var(--text-tertiary)" }}>{r.label}</dt>
					<dd style={{ margin: 0, minWidth: 0, color: "var(--text-secondary)", overflowWrap: "anywhere" }}>{r.value}</dd>
				</div>
			))}
		</dl>
	);
}

/** The brand mark with a check inside the brackets (design c3). */
function ConfirmedMark() {
	return (
		<svg width={40} height={40} viewBox="0 0 32 32" fill="none" aria-hidden="true" style={{ color: "var(--text-primary)" }}>
			<path d="M11 6 H6.5 V26 H11" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
			<path d="M21 6 H25.5 V26 H21" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
			<path d="M12 16.5l2.8 2.8L20 13.5" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

/** Reads the token from the fragment, confirms it once, and shows the answer. */
export function ConfirmRequest() {
	const [view, setView] = useState<ConfirmView>({ kind: "working" });
	// React's development double-run of effects would confirm twice and show "Already confirmed".
	const started = useRef(false);

	useEffect(() => {
		if (started.current) return;
		started.current = true;
		const token = tokenFromHash(window.location.hash);
		// Take the token out of the address bar, so it is not left in history or copied along with the page.
		if (window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
		const answer: Promise<ConfirmOutcome> = token ? confirmContactSales(token) : Promise.resolve({ kind: "not_found" });
		void answer.then(setView);
	}, []);

	if (view.kind === "working") {
		return (
			<div style={{ display: "flex", justifyContent: "center", padding: "48px 0" }}>
				<MarkLoader size="region" label="Confirming your request" />
			</div>
		);
	}

	const copy = confirmCopy(view);

	return (
		<div
			role="status"
			style={{
				border: "1px solid var(--border-strong)",
				borderRadius: "var(--radius-xl)",
				background: "var(--surface)",
				boxShadow: "var(--shadow-md)",
				padding: 36,
				display: "flex",
				flexDirection: "column",
				gap: 16,
			}}
		>
			{copy.confirmed ? <ConfirmedMark /> : null}
			<h1 style={{ ...disp, margin: 0, fontSize: 30, fontWeight: 600, lineHeight: 1.15, letterSpacing: "-0.03em", color: "var(--text-primary)" }}>
				{copy.title}
			</h1>
			<p style={{ margin: 0, color: "var(--text-secondary)", lineHeight: 1.55 }}>
				{copy.text}
				{copy.replyTo ? (
					<>
						{" "}
						<b style={{ color: "var(--text-primary)", overflowWrap: "anywhere" }}>{copy.replyTo}</b>.
					</>
				) : null}
			</p>
			<Summary rows={copy.summary} />
			<div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 4 }}>
				{copy.actions.map((a) => (
					<Button key={a.href} variant={a.primary ? "default" : "outline"} nativeButton={false} render={<a href={a.href} />}>
						{a.label}
					</Button>
				))}
			</div>
		</div>
	);
}
