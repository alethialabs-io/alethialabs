// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The small marks the approvals inbox shares: what asked (the agent's mark, or a neutral glyph), and a
// status as a `StatusBadge` with an explicit tier, because `expired`, `superseded` and `consumed` are
// not in `STATUS_TIER`.

import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { Clock, KeyRound, type LucideIcon, MessageSquare, MonitorSmartphone, SquareTerminal } from "lucide-react";
import { AgentIcon } from "@/components/agents/agent-icon";
import { agentAppFor } from "@/lib/agents/catalog";
import type { ApprovalStatus } from "@/lib/approvals/types";
import type { CredentialKind } from "@/lib/authz/types";
import { useTranslations } from "next-intl";
import { APPROVAL_STATUS } from "./approval-vocabulary";

/**
 * An approval's effective status. `pill` sets it in the full review's bordered 26px pill (approvals
 * mockup `.state-pill`, fidelity audit APR-6). The words inside stay the StatusBadge's own: `.vx-status`
 * is unlayered, so its mono capitals cannot be restyled from a utility, and a second status vocabulary
 * would be the defect the shared surface exists to prevent.
 */
export function ApprovalStatusBadge({ status, pill = false }: { status: ApprovalStatus; pill?: boolean }) {
	const t = useTranslations("approvals.words.status");
	const { tier } = APPROVAL_STATUS[status];
	if (!pill) return <StatusBadge status={status} tier={tier} label={t(status)} />;
	// The pill says the same word in sentence case (`.state-pill`: 12/500 sans), with a clock while the
	// request waits and the status dot otherwise. The word is the StatusBadge's own catalogue entry, so
	// the vocabulary stays one; only the type differs, as the mockup draws it (re-audit 2).
	return (
		<span
			data-pill
			data-status={status}
			className="inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-full border border-border-strong bg-surface px-2.5 text-ui-sm font-medium text-text-primary"
		>
			{status === "pending" ? (
				<Clock aria-hidden className="size-3.5 text-text-secondary" />
			) : (
				<StatusBadge status={status} tier={tier} showLabel={false} />
			)}
			{t(status)}
		</span>
	);
}

/** The fields of an approval that say what asked, enough to draw its mark. */
interface RequesterMarkSource {
	requester_credential: CredentialKind;
	requester_credential_name: string | null;
	requester_credential_ref: string | null;
	requester_credential_icon: string | null;
}

/** The neutral glyph of each credential that is not a connected agent: Alethia's own surfaces and tokens. */
const CREDENTIAL_GLYPH: Record<Exclude<CredentialKind, "agent_oauth">, LucideIcon> = {
	session: MonitorSmartphone,
	cli_session: SquareTerminal,
	agent_in_app: MessageSquare,
	service_token: KeyRound,
};

/**
 * The mark of what asked. A connected agent is drawn by the shared `AgentIcon`, keyed by its OAuth
 * client id: the app's brand mark when the agent catalogue knows it, otherwise the icon the app
 * registered, otherwise a neutral glyph — never a letter placeholder (spec ruling 6). Every other
 * credential gets a neutral glyph. Decorative everywhere: the app's NAME sits beside it and carries
 * the identity, so the mark is hidden from assistive tech rather than announcing the name twice.
 */
export function RequesterMark({
	approval,
	size = 14,
	className,
}: {
	approval: RequesterMarkSource;
	/** Rendered size in px. */
	size?: number;
	className?: string;
}) {
	const tc = useTranslations("approvals.words.credential");
	if (approval.requester_credential === "agent_oauth") {
		const app = approval.requester_credential_ref ? agentAppFor(approval.requester_credential_ref) : null;
		return (
			<AgentIcon
				mark={app?.mark ?? null}
				icon={app ? null : approval.requester_credential_icon}
				name={app?.name ?? approval.requester_credential_name ?? tc("agent_oauth")}
				size={size}
				decorative
				className={className}
			/>
		);
	}
	const Icon = CREDENTIAL_GLYPH[approval.requester_credential];
	return (
		<Icon
			aria-hidden
			width={size}
			height={size}
			data-mark="credential"
			className={cn("shrink-0 text-text-tertiary", className)}
		/>
	);
}
