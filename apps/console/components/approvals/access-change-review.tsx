"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// An access change's full review, `/{org}/~/approvals/changes/<id>` (approvals final design 2026-12-26
// §7). An access change is never approved only here (it is not a destroy, a plan or a production
// deploy), so its review is the inbox pane's content on its own page: the setting's before and after,
// who asked and through what, the unverified note, the digest, and the decision. The breadcrumb names
// it; the keys are the inbox's (A, D, C, ?).

import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { accessChangeInboxPath } from "@/lib/approvals/paths";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import {
	SHORTCUT_APPROVALS_APPROVE,
	SHORTCUT_APPROVALS_COPY,
	SHORTCUT_APPROVALS_DENY,
	SHORTCUT_APPROVALS_HELP,
} from "@/lib/shortcuts/registry";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";
import { AccessChangePane } from "./access-change-pane";
import type { DecisionHandle } from "./approval-decision";
import { ReadStates, UUID, useExpiryReread, useRaced } from "./approval-pane";
import { ApprovalsKeys } from "./approvals-keys";
import type { LinkCopyHandle } from "./link-copy";
import { APPROVAL_REVIEW_MEASURE } from "./layout";

/** The full review of access change `changeId`. */
export function AccessChangeReview({ changeId, orgSlug }: { changeId: string; orgSlug: string }) {
	const valid = UUID.test(changeId);
	const read = useQuery({
		...orpc.approvals.accessChanges.get.queryOptions({ input: { id: changeId } }),
		enabled: valid,
		retry: retryUnlessRefused,
		refetchOnWindowFocus: true,
	});
	const data = read.data;
	const { raced, markDecided } = useRaced(changeId, data?.request.status);
	useExpiryReread(data?.request.status === "pending" ? data.request.expires_at : null);
	const decisionRef = useRef<DecisionHandle>(null);
	const copyRef = useRef<LinkCopyHandle>(null);
	// The `A` guard counts from when the page opened.
	const openedAt = useRef(0);
	useEffect(() => {
		openedAt.current = Date.now();
	}, [changeId]);
	const [keysOpen, setKeysOpen] = useState(false);
	useShortcut(SHORTCUT_APPROVALS_APPROVE, () => decisionRef.current?.approve());
	useShortcut(SHORTCUT_APPROVALS_DENY, () => decisionRef.current?.deny());
	useShortcut(SHORTCUT_APPROVALS_COPY, () => copyRef.current?.copy());
	useShortcut(SHORTCUT_APPROVALS_HELP, () => setKeysOpen(true));

	if (!valid || !data) return <ReadStates valid={valid} error={read.error} refetch={() => void read.refetch()} />;
	return (
		<div className={cn("space-y-4", APPROVAL_REVIEW_MEASURE)} data-testid="access-change-review">
			<div className="flex justify-end">
				<ApprovalsKeys open={keysOpen} onOpenChange={setKeysOpen} />
			</div>
			<AccessChangePane
				data={data}
				href={accessChangeInboxPath(orgSlug, changeId)}
				copyRef={copyRef}
				decisionRef={decisionRef}
				openedAt={openedAt}
				raced={raced}
				onDecided={markDecided}
			/>
		</div>
	);
}
