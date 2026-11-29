// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G2: the installation lifecycle handlers write only the installation the delivery resolved to,
// whatever ids the payload carries.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import type { WebhookContext } from "@/lib/git/webhooks/dispatch";
import {
	handleInstallationEvent,
	handleInstallationRepositoriesEvent,
	type InstallationEventDeps,
} from "@/lib/git/webhooks/installation-events";

/** Recording dependencies; `listRepositories` answers with one repository. */
function deps(): InstallationEventDeps & { [K in keyof InstallationEventDeps]: ReturnType<typeof vi.fn> } {
	return {
		setStatus: vi.fn(async () => {}),
		setPermissions: vi.fn(async () => {}),
		markRepositoriesRemoved: vi.fn(async () => {}),
		listRepositories: vi.fn(async () => [{ repositoryId: "7", fullName: "acme/app", defaultBranch: "main", private: true }]),
		syncRepositories: vi.fn(async () => {}),
	};
}

/** A context for `event`/`action`, resolved to org A's installation row `gi-a`. */
function ctx(event: string, action: string | null, payload: object = {}, status: "active" | "removed" = "active"): WebhookContext {
	return {
		delivery: { provider: "github", deliveryId: "d-1", event, action, installationId: "100", payload },
		registrationId: null,
		installation: { gitInstallationId: "gi-a", orgId: "org-a", status },
		repository: null,
	};
}

describe("installation events", () => {
	it.each([
		["deleted", "removed"],
		["suspend", "suspended"],
		["unsuspend", "active"],
	])("%s moves the resolved installation to %s", async (action, status) => {
		const d = deps();
		await handleInstallationEvent(ctx("installation", action, { installation: { id: 999 } }), d);
		expect(d.setStatus).toHaveBeenCalledWith("gi-a", status);
	});

	it("new_permissions_accepted refreshes the permission snapshot", async () => {
		const d = deps();
		await handleInstallationEvent(
			ctx("installation", "new_permissions_accepted", { installation: { id: 100, permissions: { contents: "write" } } }),
			d,
		);
		expect(d.setPermissions).toHaveBeenCalledWith("gi-a", { contents: "write" });
		expect(d.setStatus).not.toHaveBeenCalled();
	});

	it("created changes nothing: binding is the install callback's", async () => {
		const d = deps();
		await handleInstallationEvent(ctx("installation", "created"), d);
		expect(d.setStatus).not.toHaveBeenCalled();
		expect(d.setPermissions).not.toHaveBeenCalled();
	});
});

describe("installation_repositories events", () => {
	it("removed marks exactly the removed repositories of the resolved installation", async () => {
		const d = deps();
		await handleInstallationRepositoriesEvent(
			ctx("installation_repositories", "removed", { repositories_removed: [{ id: 7 }, { id: 8 }] }),
			d,
		);
		expect(d.markRepositoriesRemoved).toHaveBeenCalledWith("gi-a", ["7", "8"]);
	});

	it("added re-reads the installation's list from GitHub and syncs it", async () => {
		const d = deps();
		await handleInstallationRepositoriesEvent(ctx("installation_repositories", "added", { repositories_added: [{ id: 7 }] }), d);
		expect(d.listRepositories).toHaveBeenCalledWith(null, "100");
		expect(d.syncRepositories).toHaveBeenCalledWith("gi-a", [
			{ repositoryId: "7", fullName: "acme/app", defaultBranch: "main", private: true },
		]);
	});

	it("leaves a removed installation's list alone", async () => {
		const d = deps();
		await handleInstallationRepositoriesEvent(
			ctx("installation_repositories", "added", { repositories_added: [{ id: 7 }] }, "removed"),
			d,
		);
		expect(d.listRepositories).not.toHaveBeenCalled();
		expect(d.syncRepositories).not.toHaveBeenCalled();
	});

	it("a removal with no list fails, so the delivery is recorded failed", async () => {
		await expect(handleInstallationRepositoriesEvent(ctx("installation_repositories", "removed", {}), deps())).rejects.toThrow();
	});
});
