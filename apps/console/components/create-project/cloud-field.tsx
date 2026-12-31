"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { ArrowUpRight, Plus } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { useRelativeTime } from "@/components/time/relative-time";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { byCloudDisplayOrder, cloudDisplayName } from "@/lib/cloud-providers/display-name";
import { Button } from "@repo/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";

import type { AccountOption } from "./deduce";
import type { AccountPrice } from "./use-create-project-reads";

interface CloudFieldProps {
	/** The clouds a new project can be created on: the server's offered list. */
	offered: readonly CloudProviderSlug[];
	/** The org's CONNECTED accounts on those clouds, whatever their health. */
	accounts: readonly AccountOption[];
	/** The chosen account, or `""` for none. */
	identityId: string;
	onAccount: (identityId: string) => void;
	/** Opens the connect modal for a cloud, or `null` when that cloud has no connector to open. */
	connectFor: (provider: CloudProviderSlug) => (() => void) | null;
	/** Whether the viewer may connect a cloud account. */
	canManage: boolean;
	/** The people who may connect one (owners and admins), named when the viewer may not. */
	managers: readonly string[];
	/** The org's slug, for the links to Connectors. */
	orgSlug: string;
	/** The field's error, from the form or a server refusal. */
	error: string | null;
	/** What an import's proposal would cost on each account, by account id; read for a refusal. */
	prices?: ReadonlyMap<string, AccountPrice>;
}

/** Whether the server refused to price on an account because it cannot be placed on. */
function refusedAccount(price: AccountPrice | undefined): boolean {
	return price?.status === "REFUSED" && price.reason === "unusable_identity";
}

/** The status pill's tier for an account's health: never a hue, a dot shape. */
const TIER: Readonly<Record<AccountOption["status"], StatusTier>> = {
	connected: "active",
	degraded: "caution",
	failed: "failed",
	testing: "pending",
};

/** The id used for an account row's detail line, which its radio is described by. */
function detailId(account: AccountOption): string {
	return `cloud-account-${account.identityId}-detail`;
}

/** The ids of an account row's name and descriptor, which its radio is labelled by. */
function labelIds(account: AccountOption): string {
	const base = `cloud-account-${account.identityId}`;
	return account.label ? `${base}-name ${base}-label` : `${base}-name`;
}

/**
 * "Cloud account": the org's connected accounts as one radio group, each with its health.
 *
 * Only accounts that exist are listed, never a cloud with none. A verified account and one with
 * provisioning permissions missing can be chosen; the second says what is missing, because create
 * and plan work and only deploy needs them. An account being checked, or failing its check, is
 * listed so the person knows it is there and why it cannot be picked, and is never selectable.
 *
 * With no account at all, an empty state offers Connect for each offered cloud (a modal that comes
 * back here), or, to someone who may not connect, names who can. Create works either way.
 */
export function CloudField({
	offered,
	accounts,
	identityId,
	onAccount,
	connectFor,
	canManage,
	managers,
	orgSlug,
	error,
	prices,
}: CloudFieldProps) {
	const t = useTranslations("projects.create.cloud");
	const relative = useRelativeTime();
	// The approved design lists the clouds in one order (AWS, Azure, Google Cloud, Hetzner).
	const connectable = [...offered].sort(byCloudDisplayOrder).flatMap((cloud) => {
		const open = connectFor(cloud);
		return open ? [{ cloud, open }] : [];
	});
	const managerNames = managers.join(t("namesJoiner"));
	const connectorsHref = `/${orgSlug}/~/connectors`;

	const errorLine = error ? (
		<p id="cloud_account_error" role="alert" className="text-ui-sm text-destructive">
			{error}
		</p>
	) : refusedAccount(prices?.get(identityId)) ? (
		<p role="alert" className="text-ui-sm text-foreground">
			{t("unusable")}
		</p>
	) : null;

	if (accounts.length === 0) {
		return (
			<div className="space-y-3">
				<EmptyState
					// Centred in its box, the buttons under the text, as the approved design draws it.
					className="border border-border bg-card p-5"
					title={t("none.title")}
					description={
						canManage
							? t("none.connect")
							: managers.length > 0
								? t("none.viewerNamed", { names: managerNames })
								: t("none.viewer")
					}
					action={
						canManage && connectable.length > 0 ? (
							<div className="flex flex-wrap justify-center gap-2">
								{connectable.map(({ cloud, open }) => (
									<Button key={cloud} type="button" variant="outline" size="sm" onClick={open}>
										<ProviderIcon provider={cloud} size={14} decorative />
										{t("connect", { cloud: cloudDisplayName(cloud) })}
									</Button>
								))}
							</div>
						) : undefined
					}
				/>
				{errorLine}
			</div>
		);
	}

	/** The detail line under an account, or null when a verified account needs none. */
	const detail = (account: AccountOption) => {
		const when = account.testedAt ? relative(account.testedAt) : null;
		switch (account.status) {
			case "connected":
				return null;
			case "degraded":
				return (
					<>
						{when ? t("detail.degradedWhen", { when }) : t("detail.degraded")}{" "}
						{t("detail.missing", {
							count: account.missingPermissions.length,
							permissions: account.missingPermissions.join(", "),
						})}{" "}
						<Link href={connectorsHref} className="inline-flex items-center gap-0.5 text-foreground underline underline-offset-2">
							{t("detail.grant")}
							<ArrowUpRight aria-hidden className="size-3" />
						</Link>
					</>
				);
			case "failed":
				return (
					<>
						{when ? t("detail.failedWhen", { when }) : t("detail.failed")}
						{account.lastError ? ` ${account.lastError}` : ""}{" "}
						<Link href={connectorsHref} className="inline-flex items-center gap-0.5 text-foreground underline underline-offset-2">
							{t("detail.fix")}
							<ArrowUpRight aria-hidden className="size-3" />
						</Link>
					</>
				);
			case "testing":
				return t("detail.testing");
		}
	};

	return (
		<div className="space-y-3">
			<fieldset className="border border-border bg-card">
				<legend className="sr-only">{t("legend")}</legend>
				{accounts.map((account) => {
					const checked = account.identityId === identityId;
					const disabled = !account.usable;
					const line = detail(account);
					const checkedAt =
						account.status === "connected" && account.testedAt
							? t("checkedAt", { when: relative(account.testedAt) })
							: null;
					return (
						<label
							key={account.identityId}
							data-list-item
							className={cn(
								"flex items-start gap-3 border-t border-border p-3 first-of-type:border-t-0",
								disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-muted/40",
								checked && "ring-1 ring-inset ring-foreground",
							)}
						>
							<input
								type="radio"
								name="cloud-account"
								value={account.identityId}
								checked={checked}
								disabled={disabled}
								onChange={() => onAccount(account.identityId)}
								aria-labelledby={labelIds(account)}
								aria-describedby={line ? detailId(account) : undefined}
								className="peer sr-only"
							/>
							<span
								aria-hidden="true"
								className={cn(
									"mt-1 grid size-4 shrink-0 place-items-center rounded-full border border-border bg-background peer-focus-visible:ring-2 peer-focus-visible:ring-ring",
									checked && "border-foreground",
									disabled && "border-dashed bg-transparent",
								)}
							>
								{checked ? <span className="size-2 rounded-full bg-foreground" /> : null}
							</span>
							<span className="grid size-6 shrink-0 place-items-center">
								<ProviderIcon provider={account.provider} size={18} decorative />
							</span>
							<span className="flex min-w-0 flex-1 flex-col gap-1">
								<span className="flex min-h-6 flex-wrap items-center gap-x-3">
									<span
										id={`cloud-account-${account.identityId}-name`}
										className={cn(
											"text-ui-md font-medium",
											disabled ? "text-muted-foreground" : "text-foreground",
										)}
									>
										{account.name}
									</span>
									{account.label ? (
										<span
											id={`cloud-account-${account.identityId}-label`}
											className="font-mono text-ui-sm text-muted-foreground"
										>
											{account.label}
										</span>
									) : null}
								</span>
								{line ? (
									<span id={detailId(account)} className="text-ui-sm text-muted-foreground">
										{line}
									</span>
								) : null}
							</span>
							<span className="flex min-h-6 shrink-0 items-center gap-3">
								{checkedAt ? <span className="text-ui-sm text-muted-foreground">{checkedAt}</span> : null}
								<StatusBadge
									status={account.status}
									tier={TIER[account.status]}
									label={t(`status.${account.status}`)}
								/>
							</span>
						</label>
					);
				})}
				<div className="flex items-center border-t border-border px-3 py-2">
					{canManage ? (
						connectable.length > 0 ? (
							<DropdownMenu>
								<DropdownMenuTrigger
									render={
										<Button type="button" variant="ghost" size="sm">
											<Plus aria-hidden />
											{t("connectAnother")}
										</Button>
									}
								/>
								<DropdownMenuContent align="start">
									{connectable.map(({ cloud, open }) => (
										<DropdownMenuItem key={cloud} onSelect={open}>
											<ProviderIcon provider={cloud} size={14} decorative />
											{cloudDisplayName(cloud)}
										</DropdownMenuItem>
									))}
								</DropdownMenuContent>
							</DropdownMenu>
						) : null
					) : (
						<span className="text-ui-sm text-muted-foreground">
							{managers.length > 0 ? t("viewerNamed", { names: managerNames }) : t("viewer")}
						</span>
					)}
				</div>
			</fieldset>
			{errorLine}
		</div>
	);
}
