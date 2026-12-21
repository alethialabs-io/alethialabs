"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Install or replace" (artboard A1): the three steps, for someone holding `license:manage`.
// Installing stays the operator's step (design Q1): set the environment variable, then restart.
// The console never writes the environment.

import { Button } from "@repo/ui/button";
import { LICENSE_DOCS, LICENSE_ENV, useLicenseCopy } from "./license-copy";

/** The grace period a license gets when it states none, as the "When a license ends" text names it. */
export const DEFAULT_GRACE_DAYS_SHOWN = 30;

/** One numbered step. */
function Step({ n, children }: { n: number; children: React.ReactNode }) {
	return (
		<li className="flex gap-3">
			<span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full border border-border font-mono text-ui-sm text-text-secondary">
				{n}
			</span>
			<div className="min-w-0 flex-1 pt-0.5 text-ui-md text-text-secondary">{children}</div>
		</li>
	);
}

/** The install steps. `onCheck` opens the Check a license sheet. */
export function InstallSteps({ onCheck }: { onCheck: () => void }) {
	const LICENSE = useLicenseCopy();
	return (
		<div className="space-y-4 rounded-sm border border-border bg-surface p-4" data-slot="license-install">
			<ol className="space-y-3">
				<Step n={1}>
					<div className="flex flex-wrap items-center gap-3">
						<span>{LICENSE.installStep1}</span>
						<Button size="sm" variant="outline" onClick={onCheck}>
							{LICENSE.check}
						</Button>
					</div>
				</Step>
				<Step n={2}>
					<span>{LICENSE.installStep2}</span>{" "}
					<code className="rounded-sm bg-surface-sunken px-1.5 py-0.5 font-mono text-ui-sm text-text-primary">{LICENSE_ENV}=…</code>
				</Step>
				<Step n={3}>{LICENSE.installStep3}</Step>
			</ol>
			<p className="text-ui-sm text-text-tertiary">
				{LICENSE.sendsNothing}{" "}
				<a href={LICENSE_DOCS.howLicensingWorks} target="_blank" rel="noreferrer" className="font-medium text-text-primary underline underline-offset-[3px]">
					{LICENSE.howLicensingWorks}
				</a>
			</p>
		</div>
	);
}
