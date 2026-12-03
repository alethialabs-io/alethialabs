// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879), spec §4.6: a check is rendered from an allow-list of fields. The renderer REFUSES any
// field outside it — at the top level and inside an environment line — so plan output, refusal text or
// a log line cannot ride into a check that anyone who can see the repository reads.

import { describe, expect, it } from "vitest";
import { CheckSummaryRefusedError, renderCheckOutput, safeName } from "@/lib/git/pr-loop/summary";

const DIGEST = "0123456789abcdef".repeat(4);

describe("renderCheckOutput", () => {
	it("refuses any field outside the allow-list, at any level", () => {
		const leaks: unknown[] = [
			{ outcome: "done", plan_output: "aws_db_instance.main will be created" },
			{ outcome: "design_failed", error: "dial tcp 10.0.0.1: connection refused" },
			{ outcome: "done", environments: [{ name: "prod", state: "planned", log: "…" }] },
			{ outcome: "done", environments: [{ name: "prod", state: "not_planned", reason: "secret: hunter2" }] },
			{ outcome: "done", counts: { environments: 0, components: 1, updates: 0, addon_enables: 0, addon_updates: 0, raw: 1 } },
			{ outcome: "done", environments: [{ name: "prod", state: "planned", digest: "not-a-digest" }] },
			{ outcome: "something_else" },
			{ outcome: "design_failed", failure: "config_snapshot signature verification failed" },
			{ outcome: "done", environments: [{ name: "prod", state: "failed", failure: "runner died: oom" }] },
		];
		for (const input of leaks) expect(() => renderCheckOutput(input)).toThrow(CheckSummaryRefusedError);
	});

	it("shows the digest prefix only, the verdict and the counts", () => {
		const out = renderCheckOutput({
			outcome: "done",
			counts: { environments: 0, components: 1, updates: 2, addon_enables: 0, addon_updates: 0 },
			environments: [{ name: "prod", state: "planned", verdict: "pass", digest: DIGEST }],
		});
		expect(out.conclusion).toBe("success");
		expect(out.summary).toContain("`0123456789ab`");
		expect(out.summary).not.toContain(DIGEST);
		expect(out.summary).toContain("verification pass");
		expect(out.summary).toContain("1 component(s) to create, 2 to update");
	});

	it("fails on a failed plan or a failing verdict, and is neutral when an environment was not planned", () => {
		expect(renderCheckOutput({ outcome: "done", environments: [{ name: "a", state: "failed" }] }).conclusion).toBe("failure");
		expect(
			renderCheckOutput({ outcome: "done", environments: [{ name: "a", state: "planned", verdict: "fail", digest: DIGEST }] }).conclusion,
		).toBe("failure");
		expect(
			renderCheckOutput({
				outcome: "done",
				environments: [
					{ name: "a", state: "planned", verdict: "pass", digest: DIGEST },
					{ name: "b", state: "not_planned", reason: "addon_changes" },
				],
			}).conclusion,
		).toBe("neutral");
		expect(renderCheckOutput({ outcome: "planning" }).conclusion).toBeNull();
		expect(renderCheckOutput({ outcome: "fork" }).conclusion).toBe("neutral");
	});

	it("names the job and how it ended when a loop job did not succeed (#8417)", () => {
		const notStarted = renderCheckOutput({ outcome: "design_failed", failure: "not_started" });
		expect(notStarted).toMatchObject({ conclusion: "failure", title: "The design file could not be planned" });
		expect(notStarted.summary).toBe("The design-file plan job ended before a runner started it. See the project in the console.");
		expect(renderCheckOutput({ outcome: "design_failed", failure: "failed" }).summary).toBe(
			"The design-file plan job failed. See the project in the console.",
		);
		expect(renderCheckOutput({ outcome: "design_failed" }).summary).toBe(
			"The design file could not be read or planned. See the project in the console.",
		);
		const line = renderCheckOutput({
			outcome: "done",
			environments: [{ name: "prod", state: "failed", failure: "not_started" }],
		});
		expect(line.conclusion).toBe("failure");
		expect(line.summary).toContain("**prod**: the candidate plan job ended before a runner started it");
		expect(
			renderCheckOutput({ outcome: "done", environments: [{ name: "prod", state: "failed", failure: "failed" }] }).summary,
		).toContain("**prod**: the candidate plan job failed");
	});

	it("ends neutral in fixed words once the project leaves git mode, carrying nothing else (#8501)", () => {
		const out = renderCheckOutput({ outcome: "not_git_managed" });
		expect(out).toEqual({
			title: "Not planned: this project is no longer managed in git",
			summary:
				"This project's design is now edited in the Alethia console, so this pull request is no longer planned. The design file stays in the repository and is not read.",
			conclusion: "neutral",
		});
		expect(() => renderCheckOutput({ outcome: "not_git_managed", reason: "switched by alice" })).toThrow(CheckSummaryRefusedError);
	});

	it("renders names without Markdown or control characters, and short", () => {
		expect(safeName("prod](https://evil.test)\u0007")).toBe("prodhttpsevil.test");
		expect(safeName("x".repeat(200))).toHaveLength(63);
		expect(safeName("``")).toBe("(unnamed)");
	});
});

// #8483: the changed environments the project's setting does not plan on a pull request.
describe("environments skipped by the pull-request plan setting", () => {
	it("lists each with the fixed reason and keeps the planned environments' conclusion", () => {
		const out = renderCheckOutput({
			outcome: "done",
			environments: [{ name: "staging", state: "planned", verdict: "pass", digest: DIGEST }],
			skipped_environments: ["prod"],
		});
		expect(out.conclusion).toBe("success");
		expect(out.title).toBe("Planned");
		expect(out.summary).toContain(
			"- **prod**: skipped — this project's settings do not plan it on a pull request; it is planned after the merge",
		);
	});

	it("completes neutral with its own title when the setting skips every changed environment", () => {
		const out = renderCheckOutput({ outcome: "done", environments: [], skipped_environments: ["prod", "staging"] });
		expect(out.conclusion).toBe("neutral");
		expect(out.title).toBe("Not planned on the pull request: this project's settings skip every changed environment");
		expect(out.summary).toContain("**staging**: skipped");
	});

	it("names skipped environments while the others are planning", () => {
		const out = renderCheckOutput({
			outcome: "planning",
			environments: [{ name: "staging", state: "planning" }],
			skipped_environments: ["prod"],
		});
		expect(out.conclusion).toBeNull();
		expect(out.summary).toContain("**prod**: skipped");
	});

	it("strips a skipped name and refuses anything but a list of names", () => {
		const out = renderCheckOutput({ outcome: "done", environments: [], skipped_environments: ["[x](http://evil)"] });
		expect(out.summary).toContain("**xhttpevil**: skipped");
		expect(out.summary).not.toContain("://");
		expect(() => renderCheckOutput({ outcome: "done", skipped_environments: [{ name: "prod" }] })).toThrow(
			CheckSummaryRefusedError,
		);
		expect(() => renderCheckOutput({ outcome: "done", skipped_environments: "prod" })).toThrow(CheckSummaryRefusedError);
	});
});
