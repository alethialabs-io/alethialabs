// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Dispatching a verified, claimed GitHub delivery to the handler for its event (spec
// git-app-pr-loop.md §4.4, §4.6, GIT-G2).
//
// THE TENANT IS RESOLVED HERE, ONCE, AND HANDED DOWN. A handler never reads an org, an installation or
// a repository out of the payload itself. The dispatcher:
//   1. takes the installation id from inside the verified payload and finds OUR binding of it for the
//      App that signed the delivery. No binding: the delivery is ignored, and nothing is written.
//   2. refuses every event but the installation's own lifecycle events while the installation is not
//      `active` (a suspended or removed installation drives nothing).
//   3. for an event that names a repository, re-checks that the repository is a live repository of
//      THAT installation. One that is not is ignored.
// So an event can only ever reach the org its installation is bound to, and only through a repository
// that installation holds. A handler receives the resolved installation and repository and acts on
// those rows alone.
//
// Handlers are registered per event name. The pull-request loop (GIT-G5) registers `pull_request`,
// `push` and `check_run`; this unit registers the installation lifecycle (installation-events.ts). An
// event with no handler is acknowledged and ignored.

import { installationAccountIdOf, resolveInstallRequestsForAccount } from "@/lib/git/github-app/install-requests";
import type { VerifiedWebhookDelivery } from "@/lib/git/provider/git-provider";
import {
	findInstallation,
	findInstallationRepository,
	type ResolvedInstallation,
	type ResolvedRepository,
} from "./deliveries";

/** What a handler is given: the verified delivery, and the installation and repository it resolved to. */
export interface WebhookContext {
	delivery: VerifiedWebhookDelivery;
	/** The App that signed the delivery; null for the hosted App. */
	registrationId: string | null;
	installation: ResolvedInstallation;
	/** The repository the event names, re-checked against the installation; null when it names none. */
	repository: ResolvedRepository | null;
}

/** A handler for one event. It throws when the delivery should be recorded `failed`. */
export type WebhookHandler = (ctx: WebhookContext) => Promise<void>;

/** Why a delivery was acknowledged without running a handler. */
export type IgnoredReason =
	| "no_installation"
	| "unbound_installation"
	| "installation_not_active"
	| "repository_not_in_installation"
	| "no_handler";

/** What dispatching came to. `installation` is what the delivery resolved to, for the record. */
export type DispatchResult =
	| { outcome: "processed"; installation: ResolvedInstallation }
	| { outcome: "ignored"; reason: IgnoredReason; installation: ResolvedInstallation | null };

/** The events that keep being delivered for an installation that is not `active`: its own lifecycle. */
export const LIFECYCLE_EVENTS: ReadonlySet<string> = new Set(["installation", "installation_repositories"]);

/** The lookups the dispatcher makes, replaceable in tests. */
export interface DispatchDeps {
	findInstallation: typeof findInstallation;
	findInstallationRepository: typeof findInstallationRepository;
	resolveInstallRequests?: typeof resolveInstallRequestsForAccount;
}

const defaultDeps: DispatchDeps = {
	findInstallation,
	findInstallationRepository,
	resolveInstallRequests: resolveInstallRequestsForAccount,
};

const handlers = new Map<string, WebhookHandler>();

/** Registers the handler for `event`, replacing any earlier one. */
export function registerWebhookHandler(event: string, handler: WebhookHandler): void {
	handlers.set(event, handler);
}

/** Removes the handler for `event`. For tests. */
export function unregisterWebhookHandler(event: string): void {
	handlers.delete(event);
}

/**
 * The repository id an event payload names (`repository.id`), as text, or null when it names none.
 * The id, not the name: a name changes on a rename or transfer and could then match another row.
 */
export function repositoryIdOf(payload: unknown): string | null {
	if (typeof payload !== "object" || payload === null || !("repository" in payload)) return null;
	const repository = payload.repository;
	if (typeof repository !== "object" || repository === null || !("id" in repository)) return null;
	const id = repository.id;
	return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

/**
 * Resolves a verified delivery to its installation and repository and runs the handler for its
 * event. A handler that throws propagates, so the caller records the delivery `failed`.
 */
export async function dispatchDelivery(
	delivery: VerifiedWebhookDelivery,
	registrationId: string | null,
	deps: DispatchDeps = defaultDeps,
): Promise<DispatchResult> {
	if (delivery.installationId === null) return { outcome: "ignored", reason: "no_installation", installation: null };
	const installation = await deps.findInstallation(registrationId, delivery.installationId);
	if (!installation) {
		// An owner approving a member's install REQUEST arrives as `installation.created` for an
		// installation nobody has bound yet. It ends the "Waiting for an owner" state of the requests
		// for that account (#8484) and binds nothing: binding stays with the install callback.
		const accountId = delivery.event === "installation" && delivery.action === "created"
			? installationAccountIdOf(delivery.payload)
			: null;
		if (accountId !== null) await deps.resolveInstallRequests?.(registrationId, accountId);
		return { outcome: "ignored", reason: "unbound_installation", installation: null };
	}

	const lifecycle = LIFECYCLE_EVENTS.has(delivery.event);
	if (!lifecycle && installation.status !== "active") {
		return { outcome: "ignored", reason: "installation_not_active", installation };
	}

	let repository: ResolvedRepository | null = null;
	const repoId = lifecycle ? null : repositoryIdOf(delivery.payload);
	if (repoId !== null) {
		repository = await deps.findInstallationRepository(installation.gitInstallationId, repoId);
		if (!repository) return { outcome: "ignored", reason: "repository_not_in_installation", installation };
	}

	const handler = handlers.get(delivery.event);
	if (!handler) return { outcome: "ignored", reason: "no_handler", installation };
	await handler({ delivery, registrationId, installation, repository });
	return { outcome: "processed", installation };
}
