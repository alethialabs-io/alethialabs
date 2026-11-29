// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6872: evidence is the model's CLAIM, checked by the server against the digest it was made about.
// A path that is not a digest file, or a signal that is not in it, is kept and marked unverified;
// the line is always the server's own reading, never the model's.

import { describe, expect, it } from "vitest";
import { digestFiles, locateSignal, verifyEvidence } from "@/lib/scanner/evidence";
import type { RepoDigest } from "@/types/jsonb.types";

const REPO = "https://github.com/acme/api";
const DIGEST: RepoDigest = {
	repo_url: REPO,
	scanned_at: "2026-11-29T00:00:00Z",
	file_count: 2,
	manifests: [{ path: "go.mod", content: "module acme/api\n\nrequire (\n\tgithub.com/jackc/pgx/v5 v5.7.1\n)\n" }],
	env_examples: [{ path: ".env.example", content: "PORT=8080\nREDIS_URL=redis://localhost:6379\n" }],
};

describe("verifyEvidence", () => {
	const files = digestFiles(DIGEST);

	it("verifies a signal found in a digest file and finds its line", () => {
		expect(verifyEvidence(REPO, files, [{ path: "go.mod", signal: "github.com/jackc/pgx/v5" }])).toEqual([
			{ repo_url: REPO, path: "go.mod", line: 4, signal: "github.com/jackc/pgx/v5", verified: true },
		]);
	});

	it("marks a path absent from the digest unverified, with no line", () => {
		expect(verifyEvidence(REPO, files, [{ path: "config/redis.yml", signal: "redis" }])).toEqual([
			{ repo_url: REPO, path: "config/redis.yml", signal: "redis", verified: false },
		]);
	});

	it("marks a signal that is not in the cited file unverified", () => {
		expect(verifyEvidence(REPO, files, [{ path: ".env.example", signal: "DATABASE_URL" }])[0]).toMatchObject({
			verified: false,
		});
		expect(verifyEvidence(REPO, files, [{ path: ".env.example", signal: "REDIS_URL" }])[0]).toMatchObject({
			verified: true,
			line: 2,
		});
	});
});

describe("locateSignal", () => {
	it("never locates a blank signal, which every file would contain", () => {
		expect(locateSignal("a\nb", "   ")).toBeNull();
	});
});
