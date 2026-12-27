"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The setup guide: a square topbar pill with a progress ring (`SetupGuideButton`) and the panel it
// opens at the bottom right (`SetupGuideCard`). Seven steps for an org that can invite, six
// otherwise — four to a first cluster, three under "When you're ready". Each ticks off from the
// org's REAL state (lib/onboarding/first-run.ts), never from a click, so there is no permanent
// dismiss: closing parks the guide in the pill, and the pill retires once every step is done.
//
// The panel is a landmark, not a dialog: it traps no focus and blocks nothing. Opening it from the
// pill moves focus to the current step; closing returns focus to the pill. A step that completes
// while the panel is open is announced once, politely.

import { Button } from "@repo/ui/button";
import { CommandLine } from "@repo/ui/command-line";
import { cn } from "@repo/ui/utils";
import { ChevronDown, ChevronRight, ChevronsDownUp, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";
import { type SetupStep, currentStep, getSetupSteps } from "@/components/onboarding/setup-steps";
import { StepDot, type StepDotState } from "@/components/onboarding/step-dot";
import { useCliInstallStore } from "@/lib/stores/use-cli-install-store";
import { useSetupGuideQuery, useSetupGuideStore } from "@/lib/stores/use-setup-guide-store";
import { useActiveOrgSlug, useActiveWorkspaceOrg } from "@/lib/stores/use-workspace-store";
import { useRelativeTime } from "@/components/time/relative-time";

/** The pill's DOM id, so closing the panel can hand focus back to it. */
const PILL_ID = "setup-guide-pill";

/** The steps for the active org, worded in the interface language; [] until the progress loads. */
function useSetupSteps(): SetupStep[] {
	const orgSlug = useActiveOrgSlug();
	const { data: state = null } = useSetupGuideQuery();
	const cloud = useSetupGuideStore((s) => s.cloud);
	const t = useTranslations("onboarding.setupGuide");
	const rel = useRelativeTime();
	return getSetupSteps(orgSlug, state, t, cloud, rel);
}

/**
 * Topbar entry for the setup guide: a square outline button with the progress ring and "Setup
 * guide". The count is in its accessible name and title, not inside the ring, where 8px digits
 * were unreadable. Renders nothing until the progress the `[org]` layout prefetched is there, and
 * nothing once every step is done. Holds its corner brackets while the panel is open.
 */
export function SetupGuideButton() {
	const steps = useSetupSteps();
	const open = useSetupGuideStore((s) => s.open);
	const toggle = useSetupGuideStore((s) => s.toggle);
	const t = useTranslations("onboarding.setupGuide");

	const total = steps.length;
	const done = steps.filter((s) => s.done).length;
	if (total === 0 || done === total) return null;

	return (
		<Button
			id={PILL_ID}
			variant="outline"
			size="sm"
			onClick={toggle}
			aria-expanded={open}
			aria-label={t("pillLabel", { done, total })}
			title={t("progress", { done, total })}
			data-clamped={open ? "" : undefined}
			className="gap-2"
		>
			<ProgressRing done={done} total={total} size={16} />
			<span className="hidden text-ui-md sm:inline">{t("button")}</span>
		</Button>
	);
}

/** The dot a step row shows. */
function dotState(step: SetupStep, current: SetupStep | null): StepDotState {
	if (step.done) return "done";
	if (step.phase === "running") return "running";
	if (step.phase === "failed") return "failed";
	return step === current ? "current" : "todo";
}

/**
 * The open setup guide: 290px at the bottom right (a sheet 8px from each edge on a phone). One step
 * is open at a time — the current one unless the person opened another — with its sentence, ONE
 * button and the same step as a command. Renders nothing unless open and loaded. Once every step is
 * done it says so in one line until closed, and the pill is gone.
 */
export function SetupGuideCard() {
	const steps = useSetupSteps();
	const open = useSetupGuideStore((s) => s.open);
	if (!open || steps.length === 0) return null;
	// Mounted only while open, so each opening starts on the current step with nothing collapsed.
	return <SetupGuidePanel steps={steps} />;
}

/** The open panel's body — see {@link SetupGuideCard}. */
function SetupGuidePanel({ steps }: { steps: SetupStep[] }) {
	const setOpen = useSetupGuideStore((s) => s.setOpen);
	const openCli = useCliInstallStore((s) => s.setOpen);
	const org = useActiveWorkspaceOrg();
	const t = useTranslations("onboarding.setupGuide");
	const baseId = useId();

	const current = currentStep(steps);
	const total = steps.length;
	const doneCount = steps.filter((s) => s.done).length;
	const doneKeys = steps
		.filter((s) => s.done)
		.map((s) => s.key)
		.join(",");

	// null = the current step; "" = every step collapsed.
	const [expanded, setExpanded] = useState<string | null>(null);
	// A step that completes while the panel is open is announced once (state adjusted while
	// rendering, React's pattern for "a value changed since the last render").
	const [seenDone, setSeenDone] = useState(doneKeys);
	const [announcement, setAnnouncement] = useState("");
	if (seenDone !== doneKeys) {
		const before = new Set(seenDone.split(","));
		const finished = steps.find((s) => s.done && !before.has(s.key));
		setSeenDone(doneKeys);
		if (finished) setAnnouncement(t("announceDone", { step: finished.title }));
	}

	const rowRefs = useRef(new Map<string, HTMLButtonElement>());
	const firstFocus = useRef(current?.key ?? null);
	// Opening from the pill puts focus on the current step's row.
	useEffect(() => {
		const key = firstFocus.current;
		if (key) rowRefs.current.get(key)?.focus();
	}, []);


	/** Closes the panel and hands focus back to the pill (when it is still there). */
	const close = () => {
		setOpen(false);
		document.getElementById(PILL_ID)?.focus();
	};

	const openKey = expanded ?? current?.key ?? "";
	const allDone = doneCount === total;

	const row = (step: SetupStep) => {
		const isOpen = step.key === openKey;
		const bodyId = `${baseId}-${step.key}`;
		const action = step.action;
		return (
			<li key={step.key} className="px-1.5">
				<button
					type="button"
					ref={(el) => {
						if (el) rowRefs.current.set(step.key, el);
						else rowRefs.current.delete(step.key);
					}}
					aria-expanded={isOpen}
					aria-controls={bodyId}
					onClick={() => setExpanded(isOpen ? "" : step.key)}
					className="flex w-full items-center gap-2.5 rounded-[3px] px-2 py-[7px] text-left text-ui-md text-text-primary outline-none transition-colors hover:bg-surface-muted focus-visible:bg-surface-muted focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50"
				>
					<StepDot state={dotState(step, current)} />
					<span className={cn("min-w-0 flex-1", step.done && "text-text-tertiary line-through")}>
						{step.title}
						{step.done ? <span className="sr-only">{t("done")}</span> : null}
					</span>
					{isOpen ? (
						<ChevronDown aria-hidden className="size-3.5 text-text-tertiary" />
					) : (
						<ChevronRight aria-hidden className="size-3.5 text-text-tertiary" />
					)}
				</button>
				{isOpen ? (
					<div id={bodyId} className="flex flex-col gap-2.5 pr-2 pb-2.5 pl-9">
						<p className="text-ui-sm leading-relaxed text-text-secondary">{step.description}</p>
						{step.done ? null : (
							<div>
								{action.kind === "install-cli" ? (
									<Button size="sm" onClick={() => openCli(true)}>
										{action.label}
									</Button>
								) : (
									<Button
										size="sm"
										variant={action.emphasis === "primary" ? "default" : "outline"}
										nativeButton={false}
										render={<Link href={action.href} />}
									>
										{action.label}
									</Button>
								)}
							</div>
						)}
						<CommandLine command={step.command} wrap />
					</div>
				) : null}
			</li>
		);
	};

	return (
		// `--z-sticky-bar` is the top of the in-flow ladder in packages/brand/src/tokens.css: above any
		// in-page sticky action bar this panel can float over, below the header, overlays and toasts.
		<section
			aria-label={t("button")}
			onKeyDown={(e) => {
				if (e.key === "Escape") close();
			}}
			className="fixed right-4 bottom-4 z-[var(--z-sticky-bar)] w-[290px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-[4px] border border-border bg-surface text-ui-md shadow-lg max-sm:inset-x-2 max-sm:bottom-2 max-sm:w-auto max-sm:max-w-none"
		>
			<div className="flex items-center gap-1.5 py-2 pr-1.5 pl-3.5">
				<span className="text-ui-md font-semibold">{t("button")}</span>
				<span className="mr-auto font-mono text-ui-xs text-text-tertiary">
					{doneCount}/{total}
				</span>
				{allDone ? null : (
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("collapseAll")}
						title={t("collapseAll")}
						onClick={() => setExpanded("")}
						className="text-text-tertiary"
					>
						<ChevronsDownUp />
					</Button>
				)}
				<Button variant="ghost" size="icon-xs" aria-label={t("close")} onClick={close} className="text-text-tertiary">
					<X />
				</Button>
			</div>
			<div
				role="progressbar"
				aria-label={t("button")}
				aria-valuemin={0}
				aria-valuemax={total}
				aria-valuenow={doneCount}
				aria-valuetext={t("progress", { done: doneCount, total })}
				className="mx-3.5 h-0.5 bg-border"
			>
				<div
					className="h-full bg-ink transition-[width] duration-[var(--dur-2)] ease-[var(--ease)]"
					style={{ width: `${(100 * doneCount) / total}%` }}
				/>
			</div>
			{allDone ? (
				<div className="flex items-start gap-2.5 p-3.5">
					<StepDot state="done" className="mt-px" />
					<div className="text-ui-sm leading-relaxed text-text-secondary">
						<p className="mb-0.5 font-medium text-text-primary">{t("allDoneTitle", { org: org?.name ?? "" })}</p>
						<p>{t("allDoneBody")}</p>
					</div>
				</div>
			) : (
				<ul className="max-h-[560px] overflow-auto pt-1.5 pb-2 max-sm:max-h-[52vh]">
					{steps.filter((s) => s.group === "core").map(row)}
					<li aria-hidden className="px-3.5 pt-2.5 pb-1 text-ui-xs text-text-tertiary">
						{t("later")}
					</li>
					{steps.filter((s) => s.group === "later").map(row)}
				</ul>
			)}
			<div role="status" aria-live="polite" className="sr-only">
				{announcement}
			</div>
		</section>
	);
}

/** Circular progress ring — the filled arc is done/total. The count is said by its owner, not drawn. */
function ProgressRing({ done, total, size = 16 }: { done: number; total: number; size?: number }) {
	const t = useTranslations("onboarding.setupGuide");
	const stroke = 2;
	const r = (size - stroke) / 2;
	const circumference = 2 * Math.PI * r;
	const fraction = total > 0 ? done / total : 0;

	return (
		<svg width={size} height={size} className="shrink-0 -rotate-90" aria-hidden>
			{/* ONE text node. `{done} of {total}` renders three, which React separates with `<!-- -->`
			    markers; a `<title>` cannot hold those, so the browser keeps them as text and the
			    hydrating render no longer matches — React #418 on every org page once this ring
			    was server-rendered from the layout's seed (#6114). */}
			<title>{t("ring", { done, total })}</title>
			<circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="stroke-border-strong" />
			<circle
				cx={size / 2}
				cy={size / 2}
				r={r}
				fill="none"
				strokeWidth={stroke}
				strokeLinecap="round"
				strokeDasharray={circumference}
				strokeDashoffset={circumference * (1 - fraction)}
				className="stroke-ink transition-[stroke-dashoffset]"
			/>
		</svg>
	);
}
