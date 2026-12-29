// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import type { ConnectorCategory, ConnectorWithConnection } from "@/app/server/actions/connectors";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { runWithActor } from "@/lib/authz/actor-context";
import type { Actor } from "@/lib/authz/types";
import { cloudIdentityLabel } from "@/lib/cli/project-reads";
import { readConnectorsBoard } from "@/lib/rpc/procedures/connectors";
import type { ConnectionKind, ConnectionWire } from "@/lib/validations/cli-connections";

/** The CLI's kind for a catalogue category — the Connectors page's groups, in the CLI's spelling. */
function kindOf(category: ConnectorCategory): ConnectionKind {
	switch (category) {
		case "cloud":
			return "cloud";
		case "git":
			return "git";
		case "registry":
			return "registry";
		case "helm_registry":
			return "chart_repo";
		case "secrets":
			return "secrets";
		case "observability":
			return "observability";
		case "dns":
			return "dns";
		default: {
			// A new catalogue category must be named here — otherwise this fails to compile.
			const _exhaustive: never = category;
			return _exhaustive;
		}
	}
}

/**
 * The label a cloud account has always had on the CLI (`AWS (123456789012)`), which `--cloud-account`
 * and a design file's `cloud.account` accept. The board carries the account's short descriptor (the
 * account, project or subscription id); `cloudIdentityLabel` builds the CLI label from exactly those.
 */
function cloudLabel(provider: string, descriptor: string | undefined): string {
	return cloudIdentityLabel(provider, descriptor ? { account_id: descriptor, project_id: descriptor, subscription_id: descriptor } : null);
}

/**
 * The connections one connector holds, as CLI rows. Only what the connector HAS is a row — a catalogue
 * entry with nothing connected is not a connection. Every field is named one by one, so nothing the
 * board adds later reaches the wire by default.
 */
function rowsOf(c: ConnectorWithConnection): ConnectionWire[] {
	// Only a cloud account records verification times; every other row carries them as null.
	const base = { kind: kindOf(c.category), provider: c.slug, provider_name: c.name, checked_at: null, last_passed_at: null };

	if (c.category === "cloud") {
		return (c.accounts ?? []).map((a): ConnectionWire => ({
			...base,
			id: a.identityId,
			method: "cloud_account",
			label: cloudLabel(c.slug, a.label),
			name: a.name || null,
			state: a.status,
			detail: a.status === "failed" ? (a.lastError ?? null) : null,
			missing_permissions: a.status === "degraded" ? (a.missingPermissions ?? []) : [],
			scope: a.scope ?? null,
			created_at: a.createdAt ?? null,
			checked_at: a.testedAt ?? null,
			last_passed_at: a.passedAt ?? null,
		}));
	}

	if (c.category === "git") {
		const rows: ConnectionWire[] = [];
		if (c.connected) {
			rows.push({
				...base,
				id: `link:${c.slug}`,
				method: "git_link",
				label: c.name,
				name: null,
				state: c.token_health === "expired" ? "expired" : c.token_health === "refresh_failed" ? "failed" : "connected",
				detail: c.token_health === "refresh_failed" ? "The sign-in could not be renewed. Link the account again." : null,
				missing_permissions: [],
				scope: "personal",
				created_at: c.linked_at ?? null,
			});
		}
		const app = c.github_app;
		if (app?.kind === "installed") {
			for (const i of app.installations) {
				rows.push({
					...base,
					id: i.id,
					method: "github_app",
					label: i.accountLogin,
					name: null,
					state: i.status === "suspended" ? "suspended" : "connected",
					detail: i.status === "suspended" ? "Suspended on GitHub. An owner can unsuspend it in the installation's settings." : null,
					missing_permissions: [],
					scope: "org",
					created_at: null,
				});
			}
		} else if (app?.kind === "pending_owner") {
			rows.push({
				...base,
				id: app.request.id,
				method: "github_app",
				label: app.request.accountLogin ?? c.name,
				name: null,
				state: "pending_owner",
				detail: "Waiting for an owner of the GitHub organization to approve the install.",
				missing_permissions: [],
				scope: "org",
				created_at: app.request.createdAt,
			});
		}
		for (const b of c.git_bots ?? []) {
			rows.push({
				...base,
				id: b.id,
				method: "git_bot",
				label: `${b.host}/${b.namespace}`,
				name: null,
				state: b.status === "revoked" ? "failed" : "connected",
				detail: b.status === "revoked" ? (b.lastError ?? "Refused by the provider. Replace the credential.") : null,
				missing_permissions: [],
				scope: "org",
				created_at: b.createdAt,
			});
		}
		return rows;
	}

	if (c.connected && c.credential_id) {
		return [
			{
				...base,
				id: c.credential_id,
				method: "api_key",
				label: c.name,
				name: null,
				state: c.token_health === "healthy" ? "connected" : "unverified",
				detail: c.token_health === "healthy" ? null : "The provider did not accept the credential when it was checked.",
				missing_permissions: [],
				scope: c.scope ?? null,
				created_at: null,
			},
		];
	}
	return [];
}

/**
 * The organization's connections as the CLI lists them, projected from the board's catalogue.
 *
 * WHOSE PERSONAL CONNECTIONS. The board reads under RLS as `actor.userId`, which for a service token
 * pinned to a shared org is the profile that MINTED it — not a person present. Such an actor sees the
 * org's shared connections only: personal cloud accounts, personal API keys and the minter's own git
 * sign-ins are left out, the rule `personalIdentityAuthor` states for every identity read.
 */
export function connectionsFromBoard(actor: Actor, integrations: ConnectorWithConnection[]): ConnectionWire[] {
	const ownPersonal = personalIdentityAuthor(actor) === actor.userId;
	return integrations.flatMap(rowsOf).filter((r) => ownPersonal || r.scope !== "personal");
}

/**
 * Every connection `actor` may see in its organization, read by the Connectors page's own read
 * (`readConnectorsBoard`) under the actor — one source of truth, so the CLI and the page cannot
 * disagree about what is connected or in what state.
 */
export async function readCliConnections(actor: Actor): Promise<ConnectionWire[]> {
	const board = await runWithActor(actor, () => readConnectorsBoard(actor));
	return connectionsFromBoard(actor, board.integrations);
}
