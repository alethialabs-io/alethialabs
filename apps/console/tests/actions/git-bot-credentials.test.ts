// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins the Activity records of the bot-credential writes (#9434): a save and a removal each leave one
// row naming the provider and the namespace, with a detail line saying what happened (new or
// replaced; revoked in GitLab or not), and never the token, the consumer key or its secret. A refused
// save and a removal of a credential that does not exist record nothing.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/authz/guard", () => ({ authorize: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/auth/provider-token", () => ({ providerTokenForUser: vi.fn() }));
vi.mock("@/lib/git/bot-token/store", () => ({
	saveGitlabBotCredential: vi.fn(),
	saveBitbucketBotCredential: vi.fn(),
	deleteGitBotCredential: vi.fn(),
}));

import { deleteGitBotCredential, saveGitBotCredential } from "@/app/server/actions/git-bot-credentials";
import { providerTokenForUser } from "@/lib/auth/provider-token";
import { recordActivity } from "@/lib/authz/activity";
import { authorize } from "@/lib/authz/guard";
import {
	deleteGitBotCredential as deleteStored,
	saveBitbucketBotCredential,
	saveGitlabBotCredential,
} from "@/lib/git/bot-token/store";

const ACTOR = { orgId: "org-1", userId: "user-1", credential: "session" };
const CRED_ID = "0b3c8f0e-5f7e-4d7c-9a51-2a1f4c7f9e10";

/** A saved credential's summary. */
function summary(provider: "gitlab" | "bitbucket", kind: string, namespace: string) {
	return {
		id: CRED_ID,
		provider,
		host: provider === "gitlab" ? "gitlab.com" : "bitbucket.org",
		namespace,
		kind,
		clientId: provider === "bitbucket" ? "CANARY-key" : null,
		status: "active",
		lastError: null,
		tokenExpiresAt: null,
		rotatedAt: null,
		lastUsedAt: null,
		createdAt: "2026-12-24T10:00:00.000Z",
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorize).mockResolvedValue(ACTOR as never);
});

describe("saveGitBotCredential", () => {
	it("records a new GitLab credential, named by provider and namespace", async () => {
		vi.mocked(saveGitlabBotCredential).mockResolvedValue({
			ok: true,
			credential: summary("gitlab", "gitlab_group_token", "acme/platform"),
			replaced: false,
		} as never);
		const res = await saveGitBotCredential({ provider: "gitlab", owner: "group", namespace: "acme/platform", token: "CANARY-token" });
		expect(res).toMatchObject({ ok: true });
		expect(recordActivity).toHaveBeenCalledTimes(1);
		expect(recordActivity).toHaveBeenCalledWith(ACTOR, "git_bot_credential.saved", { type: "git_bot_credential", id: CRED_ID }, {
			resourceName: "GitLab acme/platform",
			reason: "group access token · new",
		});
	});

	it("says when a save replaced the previous credential, and never records the secret", async () => {
		vi.mocked(saveBitbucketBotCredential).mockResolvedValue({
			ok: true,
			credential: summary("bitbucket", "bitbucket_oauth_consumer", "acme"),
			replaced: true,
		} as never);
		await saveGitBotCredential({ provider: "bitbucket", namespace: "acme", clientId: "CANARY-key", clientSecret: "CANARY-secret" });
		expect(recordActivity).toHaveBeenCalledWith(
			ACTOR,
			"git_bot_credential.saved",
			{ type: "git_bot_credential", id: CRED_ID },
			{ resourceName: "Bitbucket acme", reason: "OAuth consumer · replaced the previous credential" },
		);
		expect(JSON.stringify(vi.mocked(recordActivity).mock.calls)).not.toContain("CANARY");
	});

	it("checks a bot user's token with the person's own GitLab token, and names the kind in the record", async () => {
		vi.mocked(providerTokenForUser).mockResolvedValue("CANARY-person");
		vi.mocked(saveGitlabBotCredential).mockResolvedValue({
			ok: true,
			credential: summary("gitlab", "gitlab_personal_token", "acme/platform"),
			replaced: false,
		} as never);
		await saveGitBotCredential({ provider: "gitlab", owner: "user", namespace: "acme/platform", token: "CANARY-token" });
		expect(providerTokenForUser).toHaveBeenCalledWith("user-1", "gitlab");
		expect(saveGitlabBotCredential).toHaveBeenCalledWith(expect.objectContaining({ owner: "user", checkerToken: "CANARY-person" }));
		expect(vi.mocked(recordActivity).mock.calls[0][3]).toMatchObject({ reason: "bot user's personal access token · new" });
		expect(JSON.stringify(vi.mocked(recordActivity).mock.calls)).not.toContain("CANARY");
	});

	it("never reads the person's GitLab token for a group or project token", async () => {
		vi.mocked(saveGitlabBotCredential).mockResolvedValue({ ok: false, field: "token", message: "refused" });
		await saveGitBotCredential({ provider: "gitlab", owner: "group", namespace: "acme", token: "t" });
		expect(providerTokenForUser).not.toHaveBeenCalled();
		expect(saveGitlabBotCredential).toHaveBeenCalledWith(expect.objectContaining({ checkerToken: null }));
	});

	it("records nothing when the save was refused", async () => {
		vi.mocked(saveGitlabBotCredential).mockResolvedValue({ ok: false, field: "token", message: "refused" });
		const res = await saveGitBotCredential({ provider: "gitlab", owner: "project", namespace: "acme/app", token: "t" });
		expect(res).toMatchObject({ ok: false });
		expect(recordActivity).not.toHaveBeenCalled();
	});
});

describe("deleteGitBotCredential", () => {
	it("records a GitLab removal and whether GitLab confirmed the revoke", async () => {
		vi.mocked(deleteStored).mockResolvedValue({
			id: CRED_ID,
			provider: "gitlab",
			namespace: "acme/platform",
			kind: "gitlab_project_token",
			revoked: true,
		});
		expect(await deleteGitBotCredential({ id: CRED_ID })).toMatchObject({ ok: true });
		expect(deleteStored).toHaveBeenCalledWith("org-1", CRED_ID);
		expect(recordActivity).toHaveBeenCalledWith(ACTOR, "git_bot_credential.removed", { type: "git_bot_credential", id: CRED_ID }, {
			resourceName: "GitLab acme/platform",
			reason: "project access token · token revoked in GitLab",
		});
	});

	it("says a GitLab token that was not confirmed revoked lapses at its expiry", async () => {
		vi.mocked(deleteStored).mockResolvedValue({
			id: CRED_ID,
			provider: "gitlab",
			namespace: "acme",
			kind: "gitlab_group_token",
			revoked: false,
		});
		await deleteGitBotCredential({ id: CRED_ID });
		expect(vi.mocked(recordActivity).mock.calls[0][3]).toMatchObject({
			reason: "group access token · GitLab did not confirm the revoke; the token lapses at its expiry",
		});
	});

	it("records nothing for a credential that does not exist", async () => {
		vi.mocked(deleteStored).mockResolvedValue(null);
		expect(await deleteGitBotCredential({ id: CRED_ID })).toMatchObject({ ok: false, error: { kind: "not-found" } });
		expect(recordActivity).not.toHaveBeenCalled();
	});
});
