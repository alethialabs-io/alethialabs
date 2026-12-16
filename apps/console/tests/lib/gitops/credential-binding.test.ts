// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The refresher ServiceAccount name is derived on BOTH sides (#9446): the console names it when a binding
// is registered, and the runner derives it to remove a refresher when no binding was registered
// (packages/core/provisioner/git_refresher.go, GitRefresherServiceAccount). Both tests pin this vector,
// so a change to either derivation fails here or there.

import { describe, expect, it } from "vitest";
import { refresherServiceAccount, refresherSubject } from "@/lib/gitops/credential-binding";

describe("refresherServiceAccount", () => {
	it("is the prefix plus 12 hex of sha256(environment id) — the vector the Go side pins", () => {
		expect(refresherServiceAccount("22222222-2222-2222-2222-222222222222")).toBe(
			"alethia-git-repo-token-05d17100b346",
		);
	});

	it("names the subject Kubernetes issues for it", () => {
		expect(refresherSubject("22222222-2222-2222-2222-222222222222")).toBe(
			"system:serviceaccount:argocd:alethia-git-repo-token-05d17100b346",
		);
	});
});
