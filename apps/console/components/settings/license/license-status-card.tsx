// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The License page's status card (artboards A1–A6, A11): one row per fact, read from the instance
// edition on the server. "Licensed to" is drawn only when the read carries it, which it does only
// for someone holding `license:manage` (Q8). No "use client": it renders from either side.

import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import type { ReactNode } from "react";
import type { LicenseStatusView } from "@/lib/license/types";
import type { InstanceCapability, InstanceLicenseState } from "@/types/edition.types";
import { useLicenseCopy } from "./license-copy";

/** The badge tier each state draws with: filled, a ring with a dot, half, a ring, dashed. */
const STATE_TIER: Record<InstanceLicenseState, StatusTier> = {
	active: "active",
	expiring: "caution",
	grace: "pending",
	expired: "failed",
	invalid: "failed",
	unknown: "disabled",
	none: "idle",
};

/** The state's badge. */
function LicenseStateBadge({ state }: { state: InstanceLicenseState }) {
	const LICENSE = useLicenseCopy();
	return <StatusBadge status={state} tier={STATE_TIER[state]} label={LICENSE.badge[state]} />;
}

/** Whole days between two instants, for the grace period's length. */
function daysBetween(fromIso: string, toIso: string): number {
	return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000);
}

/** One labelled row of the card. */
function Row({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="grid gap-1 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
			<dt className="text-ui-sm text-text-tertiary">{label}</dt>
			<dd className="min-w-0 text-ui-md text-text-primary">{children}</dd>
		</div>
	);
}

/** The capability chips, in display order. */
function CapabilityList({ capabilities }: { capabilities: readonly InstanceCapability[] }) {
	const LICENSE = useLicenseCopy();
	return (
		<ul className="flex flex-wrap gap-1.5" aria-label={LICENSE.unlocks}>
			{capabilities.map((capability) => (
				<li key={capability} className="rounded-sm border border-border bg-surface-sunken px-2 py-0.5 text-ui-sm text-text-secondary">
					{LICENSE.capability(capability)}
				</li>
			))}
		</ul>
	);
}

/** The rows of a license whose claims are known: active, expiring, grace or expired. */
function DatedRows({ status, now }: { status: LicenseStatusView; now: Date }) {
	const LICENSE = useLicenseCopy();
	const { state, expiresAt, graceEndsAt } = status;
	if (state === "grace" && expiresAt !== null && graceEndsAt !== null) {
		return (
			<>
				<Row label={LICENSE.ended}>{LICENSE.dateWithDistance(expiresAt, now)}</Row>
				<Row label={LICENSE.graceEnds}>{LICENSE.dateWithDistance(graceEndsAt, now)}</Row>
			</>
		);
	}
	if (state === "expired") {
		return (
			<Row label={LICENSE.ended}>
				{expiresAt === null ? "—" : LICENSE.day(expiresAt)}
				{graceEndsAt === null ? null : ` · ${LICENSE.graceEndedOn(LICENSE.day(graceEndsAt))}`}
			</Row>
		);
	}
	return (
		<>
			<Row label={LICENSE.expires}>{expiresAt === null ? LICENSE.noEnd : LICENSE.dateWithDistance(expiresAt, now)}</Row>
			{expiresAt !== null && graceEndsAt !== null ? (
				<Row label={LICENSE.gracePeriod}>
					{state === "expiring"
						? LICENSE.graceUntil(LICENSE.day(graceEndsAt))
						: LICENSE.graceAfterEnd(daysBetween(expiresAt, graceEndsAt))}
				</Row>
			) : null}
		</>
	);
}

/** What the license unlocks, or the sentence for a state that unlocks nothing. */
function UnlocksRow({ status }: { status: LicenseStatusView }) {
	const LICENSE = useLicenseCopy();
	switch (status.state) {
		case "invalid":
			return <Row label={LICENSE.unlocks}>{LICENSE.unlocksNothingInvalid}</Row>;
		case "unknown":
			return <Row label={LICENSE.unlocks}>{LICENSE.unlocksNothingUnknown}</Row>;
		case "expired":
			return <Row label={LICENSE.wasUnlocking}>{LICENSE.unlocksNothingExpired}</Row>;
		default:
			return (
				<Row label={LICENSE.unlocks}>
					<CapabilityList capabilities={status.capabilities} />
				</Row>
			);
	}
}

/**
 * The status card. An invalid or unknown license shows no claims: an unverified license has no
 * trusted contents (A5), and an unknown one was not read (A6). `showLicensee` is the viewer's
 * `license:manage`: without it there is no "Licensed to" row at all (A11, Q8).
 */
export function LicenseStatusCard({ status, now, showLicensee }: { status: LicenseStatusView; now: Date; showLicensee: boolean }) {
	const LICENSE = useLicenseCopy();
	const claimsKnown = status.state !== "invalid" && status.state !== "unknown";
	return (
		<dl className="divide-y divide-border rounded-sm border border-border bg-surface px-4" data-slot="license-status">
			<Row label={LICENSE.status}>
				<LicenseStateBadge state={status.state} />
			</Row>
			{showLicensee && status.state !== "unknown" ? (
				<Row label={LICENSE.licensedTo}>{claimsKnown && status.subject !== null ? status.subject : "—"}</Row>
			) : null}
			{claimsKnown && status.tier !== null ? <Row label={LICENSE.tier}>{tierLabel(status.tier)}</Row> : null}
			{claimsKnown ? <DatedRows status={status} now={now} /> : null}
			<UnlocksRow status={status} />
		</dl>
	);
}

/** The tier as a person reads it: the license's own word, first letter capitalised. */
export function tierLabel(tier: string): string {
	return tier.length === 0 ? tier : `${tier.charAt(0).toUpperCase()}${tier.slice(1)}`;
}
