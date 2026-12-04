"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Check } from "lucide-react";

import { formatMonthlyRate } from "@repo/format";
import { NOT_OFFERED_SHORT } from "@/components/connectors/connectors-query";
import { manageReason } from "@/components/errors/manage-gate";
import { PROVIDERS, type CloudProviderSlug } from "@/lib/cloud-providers";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { ProviderIcon } from "@repo/ui/provider-icon";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";

import type { AccountOption, UnofferedCloud } from "./deduce";
import type { AccountPrice } from "./use-create-project-reads";

/** What a refused account says, under the account it is about. */
export const UNUSABLE_ACCOUNT =
	"That account can no longer be used for new projects (it was removed or lost its verification). Pick another, or check it in Connectors.";

interface CloudFieldProps {
	/** The clouds a new project can be created on — the server's offered list. */
	offered: readonly CloudProviderSlug[];
	/** The org's accounts on those clouds. */
	accounts: readonly AccountOption[];
	/** Connected clouds that are not offered for new projects. */
	unoffered: readonly UnofferedCloud[];
	provider: CloudProviderSlug;
	identityId: string;
	onProvider: (provider: CloudProviderSlug) => void;
	onAccount: (identityId: string) => void;
	/** Opens the connect sheet for a cloud, or `null` when that cloud has no connector to open. */
	connectFor: (provider: CloudProviderSlug) => (() => void) | null;
	/** Whether the viewer may connect a cloud account. */
	canManage: boolean;
	/** The field's error, from the form or a server refusal. */
	error: string | null;
	/**
	 * What an import's proposal would cost on each account, by account id (GIT-A2). Absent for a
	 * starting point with no proposal, and empty until every scan has finished.
	 */
	prices?: ReadonlyMap<string, AccountPrice>;
}

/** Whether the server refused to price on an account because it cannot be placed on. */
function refusedAccount(price: AccountPrice | undefined): boolean {
	return price?.status === "REFUSED" && price.reason === "unusable_identity";
}

/** One account's price beside its name: a skeleton while it is read, nothing when it has none. */
export function AccountPriceTag({ price }: { price: AccountPrice | undefined }) {
	if (price === undefined) return null;
	if (price.status === "PRICING") {
		return <Skeleton aria-label="Pricing" className="inline-block h-3.5 w-16 align-middle" />;
	}
	if (price.status !== "PRICED" || price.monthly === null) return null;
	return <span className="font-mono text-ui-xs text-muted-foreground">{formatMonthlyRate(price.monthly)}</span>;
}

/** The account's name with its id, project or subscription when there is one. */
function accountText(account: AccountOption): string {
	return account.label ? `${account.name} (${account.label})` : account.name;
}

/**
 * "Cloud": the offered clouds as one native radio group, each saying whether the org has an
 * account there. The cloud's account is chosen for the person — the first usable one — and a
 * second account on the same cloud adds a picker. A cloud with no account offers Connect in place;
 * an account that failed verification offers Reconnect. Connected clouds this release does not
 * offer are listed with the reason, never as a choice.
 */
export function CloudField({
	offered,
	accounts,
	unoffered,
	provider,
	identityId,
	onProvider,
	onAccount,
	connectFor,
	canManage,
	error,
	prices,
}: CloudFieldProps) {
	const onCloud = accounts.filter((a) => a.provider === provider);
	const usable = onCloud.filter((a) => a.usable);
	const broken = onCloud.filter((a) => !a.usable);
	const connect = connectFor(provider);
	const connectReason = manageReason({ canManage });
	const name = PROVIDERS[provider].shortName;

	return (
		<div className="space-y-3">
			<fieldset>
				<legend className="sr-only">Cloud</legend>
				<div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
					{offered.map((cloud) => {
						const checked = cloud === provider;
						const hasAccount = accounts.some((a) => a.provider === cloud && a.usable);
						return (
							<label
								key={cloud}
								className={cn(
									"flex cursor-pointer items-center gap-2.5 border border-border bg-card px-3 py-2.5 transition-colors hover:border-ring has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
									checked && "border-foreground",
								)}
							>
								<input
									type="radio"
									name="provider"
									value={cloud}
									checked={checked}
									onChange={() => onProvider(cloud)}
									className="sr-only"
									aria-label={PROVIDERS[cloud].shortName}
									aria-describedby={`cloud-${cloud}-status`}
								/>
								<ProviderIcon provider={cloud} size={18} decorative mono={!hasAccount} />
								<span className="min-w-0">
									<span className="block text-ui-sm font-medium text-foreground">
										{PROVIDERS[cloud].shortName}
									</span>
									<span
										id={`cloud-${cloud}-status`}
										className="flex items-center gap-1 text-ui-2xs text-muted-foreground"
									>
										{hasAccount ? (
											<>
												<Check aria-hidden="true" className="size-3" />
												Connected
											</>
										) : (
											"Not connected"
										)}
									</span>
								</span>
							</label>
						);
					})}
				</div>
			</fieldset>

			{usable.length > 1 ? (
				<div className="flex items-center gap-3">
					<span id="cloud-account-label" className="text-ui-sm text-muted-foreground">
						Account
					</span>
					<Select value={identityId} onValueChange={(value) => onAccount(value ?? "")}>
						<SelectTrigger className="w-full max-w-[320px]" aria-labelledby="cloud-account-label">
							<SelectValue placeholder="Pick an account" />
						</SelectTrigger>
						<SelectContent>
							{usable.map((account) => (
								<SelectItem key={account.identityId} value={account.identityId}>
									<span className="flex w-full items-center justify-between gap-3">
										<span>{accountText(account)}</span>
										<AccountPriceTag price={prices?.get(account.identityId)} />
									</span>
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			) : usable.length === 1 && usable[0] ? (
				<p className="flex flex-wrap items-center gap-2 text-ui-sm text-muted-foreground">
					<span>
						Using <span className="text-foreground">{accountText(usable[0])}</span>.
					</span>
					<AccountPriceTag price={prices?.get(usable[0].identityId)} />
				</p>
			) : (
				<div className="flex flex-wrap items-center gap-3">
					<p className="text-ui-sm text-muted-foreground">
						{broken[0]
							? `${accountText(broken[0])} could not be verified.`
							: `No ${name} account connected.`}{" "}
						You can create the project now and connect one in Architecture.
					</p>
					{connect ? (
						<DisabledReason reason={connectReason}>
							<Button type="button" variant="outline" size="sm" onClick={connect}>
								{broken[0] ? `Reconnect ${name}` : `Connect ${name}`}
							</Button>
						</DisabledReason>
					) : null}
				</div>
			)}

			{error ? (
				<p id="cloud_account_error" role="alert" className="text-ui-sm text-destructive">
					{error}
				</p>
			) : refusedAccount(prices?.get(identityId)) ? (
				<p role="alert" className="text-ui-sm text-foreground">
					{UNUSABLE_ACCOUNT}
				</p>
			) : null}

			{unoffered.length > 0 ? (
				<ul className="space-y-1">
					{unoffered.map((cloud) => (
						<li key={cloud.slug} className="text-ui-xs text-muted-foreground">
							{cloud.name}: {NOT_OFFERED_SHORT}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
