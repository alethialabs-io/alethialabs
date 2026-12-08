// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO TIGHTENING THE SIGN-IN POLICY WOULD STEP UP (EDN-E9-UI, #8656), as the confirmation shows it:
// the read's `wouldStepUp`, counted under the setting the change proposes (Q11), so the list is exact.
// At most `SIGN_IN_STEP_UP_LIST_CAP` (50) are named, by name then email, and the rest counted ("and 3
// more"), never paged: the read is capped on the server, and the confirmation is not where the
// members list lives. A viewer who is not told (`null`) gets the sentence without a number, never "0".

import { StatusBadge } from "@repo/ui/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import type { SignInStepUp } from "@/lib/rpc/procedures/sign-in-policy";
import { membersCount, STEP_UP_REASON_LABELS } from "./policy-copy";

/** The props of {@link StepUpList}. */
export interface StepUpListProps {
	/** The read's answer; null means the viewer was not told, never "nobody". */
	stepUp: SignInStepUp | null;
	/** The organization's name, for the sentences. */
	orgName: string;
}

/** The count, the table of the named, and "and N more". */
export function StepUpList({ stepUp, orgName }: StepUpListProps) {
	if (stepUp === null) {
		return (
			<p className="text-ui-md text-text-secondary" data-slot="step-up-unknown">
				Members without a second factor will be asked at their next request.
			</p>
		);
	}
	if (stepUp.count === 0) {
		return (
			<p className="text-ui-md text-text-secondary" data-slot="step-up-none">
				Every member of {orgName} already holds a factor this accepts. Nobody is asked anything new.
			</p>
		);
	}
	const unnamed = stepUp.count - stepUp.members.length;
	return (
		<div className="space-y-2" data-slot="step-up-list">
			<p className="text-ui-md text-text-primary">
				<span className="font-medium">{membersCount(stepUp.count)}</span> will be asked to set up or confirm a second
				factor at their next request in {orgName}. Nobody is signed out now.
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
						{stepUp.members.map((m) => (
							<TableRow key={m.userId} data-list-item="">
								<TableCell className="align-top">
									<span className={m.name ? "block text-text-primary" : "block text-text-tertiary"}>
										{m.name ?? "(no name)"}
									</span>
									<span className="block font-mono text-ui-xs text-text-secondary" data-ph-mask>
										{m.email}
									</span>
								</TableCell>
								<TableCell className="align-top">
									<StatusBadge
										status={m.reason}
										tier={m.reason === "no_second_factor" ? "idle" : "pending"}
										label={STEP_UP_REASON_LABELS[m.reason]}
									/>
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</div>
			{unnamed > 0 ? <p className="text-ui-sm text-text-secondary">And {unnamed} more.</p> : null}
		</div>
	);
}
