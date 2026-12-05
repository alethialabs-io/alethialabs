"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Revoking a SCIM credential (EDN-E7-UI, #8652; design board 8; destructive-actions.yaml
// `scim.credential.revoke`): a yes/no question (`ConfirmAction level="confirm"`), because it cannot be
// taken back and the identity provider loses it at once, as a bearer token and through OAuth. When it
// is the connection's ONLY live credential the question says so: provisioning stops, and signing in
// with SSO still adds nobody while the connection exists.
//
// Works without the entitlement (Q20): a lapsed organization can still shut off what it set up.

import { formatRelative } from "@repo/format";
import { revokeScimCredential } from "@/app/server/actions/scim";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ScimCredentialRow } from "@/lib/rpc/procedures/scim";
import { orpc } from "@/lib/rpc/client";

/** The credential being revoked, and what the question needs to know about its connection. */
export interface RevokeTarget {
	connectionId: string;
	/** How the question names the connection. */
	label: string;
	credential: ScimCredentialRow;
	/** Whether it is the connection's only live credential. */
	onlyLive: boolean;
}

/** What revoking does, as the question lists it. */
export function revokeConsequences(target: RevokeTarget): string[] {
	if (target.onlyLive) {
		return [
			`This is ${target.label}'s only live credential. ${target.label} stops provisioning and deprovisioning until you issue a new one. Signing in with SSO still won't add members while the connection exists.`,
			"If you meant to replace it, issue a new credential first.",
			"This can't be undone.",
		];
	}
	return [
		`${target.label} can no longer use it, as a bearer token or through OAuth. Access tokens issued from it stop at once.`,
		`${target.label} keeps provisioning with the other live credential.`,
		"This can't be undone.",
	];
}

/** The revoke confirmation; closed while `target` is null. */
export function RevokeCredentialDialog({ target, onClose }: { target: RevokeTarget | null; onClose: () => void }) {
	const revoke = useActionMutation(revokeScimCredential, {
		invalidates: [orpc.scim.key()],
		successMessage: "Credential revoked. Recorded in Activity.",
	});
	const used = target?.credential.lastUsedAt ? `last used ${formatRelative(target.credential.lastUsedAt)}` : "never used";
	return (
		<ConfirmAction<{ connectionId: string; credentialId: string }>
			open={target !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Revoke this credential?"
			description={target ? `${target.credential.credentialId} · ${used}` : ""}
			confirmLabel="Revoke credential"
			pendingLabel="Revoking…"
			severity={{ level: "confirm" }}
			gateLabel="What revoking does"
			gate={
				target ? (
					<ul className="list-disc space-y-1 pl-5 text-ui-sm text-text-secondary">
						{revokeConsequences(target).map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
				) : undefined
			}
			mutation={revoke}
			variables={target ? { connectionId: target.connectionId, credentialId: target.credential.credentialId } : null}
		/>
	);
}
