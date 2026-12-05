// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO SWITCHING ENFORCED SSO ON WOULD LOCK OUT (EDN-E5-UI, #8650), as the turn-on confirmation and the
// approval of an agent's `sso_policy` request both show it (Q7): the same list in the same words.
//
// It is what `rpc.ssoEnforcement.state` returns, nothing more: at most `SSO_LOCKOUT_LIST_CAP` (50)
// named, in the read's order (name, then email), the rest counted ("and 23 more"), never paged —
// the read is capped on the server, and the confirmation is not where the members list lives. The
// reasons are the CLI's words (apps/cli/cmd/sso_policy.go). Owners are never in it: they keep their
// email-code entry.

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import type { SsoLockout } from "@/lib/rpc/procedures/sso-enforcement";
import { SSO_LOCKOUT_REASON_LABELS } from "@/lib/validations/sso-enforcement";
import { joinPhrase, lockoutSplit, membersPhrase } from "./sso-policy-copy";

/** The props of {@link LockoutList}. */
export interface LockoutListProps {
	/** The read's answer; null means the viewer was not told, never "nobody". */
	lockout: SsoLockout;
	/** The organization's name, for the sentences. */
	orgName: string;
	/** How the verified provider is named: its id when there is one, else "your identity provider". */
	providerLabel: string;
	/** The verified domains, for "an address at …". */
	domains: readonly string[];
}

/**
 * The lock-out answer: "No current member would be locked out." for none, otherwise the count (split
 * by reason when not everyone is named), the table of the named, and what to do about each reason.
 */
export function LockoutList({ lockout, orgName, providerLabel, domains }: LockoutListProps) {
	if (lockout.count === 0) {
		return (
			<div className="space-y-1 rounded-md border border-border bg-surface px-4 py-3" data-slot="sso-lockout-none">
				<p className="text-ui-md font-medium text-text-primary">No current member would be locked out.</p>
				<p className="text-ui-sm text-text-secondary">
					Everyone in {orgName} has an address at {domains.length === 0 ? "a verified domain" : joinPhrase(domains, "or")} and has signed in through {providerLabel}.
				</p>
			</div>
		);
	}

	const unnamed = lockout.count - lockout.members.length;
	const split = unnamed > 0 ? lockoutSplit(lockout.byReason, providerLabel, domains) : [];
	return (
		<div className="space-y-2" data-slot="sso-lockout-list">
			<p className="text-ui-md text-text-primary">
				<span className="font-medium">{membersPhrase(lockout.count)} would be locked out</span>
				{split.map((part) => (
					<span key={part} className="text-text-secondary">
						{" · "}
						{part}
					</span>
				))}
			</p>
			<div className="rounded-md border border-border">
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Member</TableHead>
							<TableHead>Why</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{lockout.members.map((m) => (
							<TableRow key={m.userId} data-list-item="">
								<TableCell className="align-top">
									<span className={m.name ? "block text-text-primary" : "block text-text-tertiary"}>
										{m.name ?? "No name"}
									</span>
									<span className="block font-mono text-ui-xs text-text-secondary" data-ph-mask>
										{m.email}
									</span>
								</TableCell>
								<TableCell className="whitespace-normal align-top text-text-secondary">
									{SSO_LOCKOUT_REASON_LABELS[m.reason]}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</div>
			{unnamed > 0 ? (
				<p className="text-ui-sm text-text-secondary">
					Showing the first {lockout.members.length} by name. And {unnamed} more not listed here.
				</p>
			) : (
				<p className="text-ui-sm text-text-secondary">
					Members who never signed in through {providerLabel} can do so now. Members outside the verified domains
					never can: change their address in your identity provider, or remove them from {orgName}.
				</p>
			)}
		</div>
	);
}
