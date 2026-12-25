// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's runner-release actions (app/server/actions/deletion.ts, #9932): the runner is read in
// the caller's organization before the PDP is asked, both need `runner:release`, both run only for a
// person's own session, and the release also needs the typed runner name, a reason and a downloaded
// bundle's digest.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeRead: vi.fn(), authorizeDeferred: vi.fn(), currentActor: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/promotions/org-binding", () => ({ assertProjectInActorOrg: vi.fn() }));
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(() => ({ transaction: (cb: (tx: unknown) => unknown) => cb("tx") })),
	withActorScope: vi.fn(),
}));
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: vi.fn() }));
vi.mock("@/lib/deletion/runner-release", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/deletion/runner-release")>();
	return {
		...real,
		readRunnerReleaseSubject: vi.fn(),
		buildRunnerHandover: vi.fn(),
		releaseRunner: vi.fn(),
	};
});

import { downloadRunnerHandoverBundle, releaseRunnerAction } from "@/app/server/actions/deletion";
import { recordActivity } from "@/lib/authz/activity";
import { authorizeDeferred, currentActor } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { ReleaseRefusedError } from "@/lib/deletion/release";
import {
	buildRunnerHandover,
	readRunnerReleaseSubject,
	releaseRunner,
	type RunnerReleaseSubject,
} from "@/lib/deletion/runner-release";

const R = "44444444-4444-4444-8444-444444444444";
const DIGEST = "b".repeat(64);
const actor = { userId: "user-1", orgId: "org-1", credential: "session" };
const SUBJECT: RunnerReleaseSubject = {
	runnerId: R,
	runnerName: "eu-runner",
	provisioning: "deployed",
	cloudIdentityId: "ci-1",
	provider: "aws",
	accountName: "123456789012",
	lifecycleBusy: false,
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(currentActor).mockResolvedValue(actor as never);
	vi.mocked(authorizeDeferred).mockResolvedValue(actor as never);
	vi.mocked(readRunnerReleaseSubject).mockResolvedValue(SUBJECT);
	vi.mocked(buildRunnerHandover).mockResolvedValue({
		bundle: { bytes: new Uint8Array([1, 2, 3]), sha256: DIGEST },
		resources: 3,
		fileName: "eu-runner-runner-handover.tar.gz",
	});
	vi.mocked(releaseRunner).mockResolvedValue({ resources: 3 });
});

describe("downloadRunnerHandoverBundle", () => {
	it("reads the runner in the caller's org, needs runner:release, and records the download", async () => {
		expect(await downloadRunnerHandoverBundle({ runnerId: R })).toEqual({
			ok: true,
			data: { fileName: "eu-runner-runner-handover.tar.gz", base64: "AQID", sha256: DIGEST, resources: 3, sizeBytes: 3 },
		});
		expect(readRunnerReleaseSubject).toHaveBeenCalledWith(expect.anything(), "org-1", R);
		expect(authorizeDeferred).toHaveBeenCalledWith("release", { type: "runner", id: R });
		expect(recordActivity).toHaveBeenCalledWith(actor, "download_handover", { type: "runner", id: R }, { resourceName: "eu-runner" });
	});

	it("another organization's runner reads as not found, and the PDP is never asked", async () => {
		vi.mocked(readRunnerReleaseSubject).mockResolvedValue(null);
		expect(await downloadRunnerHandoverBundle({ runnerId: R })).toMatchObject({ ok: false, error: { kind: "not-found" } });
		expect(authorizeDeferred).not.toHaveBeenCalled();
	});

	it("someone who may destroy but not release gets nothing", async () => {
		vi.mocked(authorizeDeferred).mockRejectedValue(new ForbiddenError("release", { type: "runner", id: R }));
		expect(await downloadRunnerHandoverBundle({ runnerId: R })).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(buildRunnerHandover).not.toHaveBeenCalled();
	});

	it("a runner Alethia does not manage, or one a lifecycle job holds, is refused", async () => {
		vi.mocked(readRunnerReleaseSubject).mockResolvedValue({ ...SUBJECT, provisioning: "registered" });
		expect(await downloadRunnerHandoverBundle({ runnerId: R })).toMatchObject({ ok: false, error: { kind: "conflict" } });
		vi.mocked(readRunnerReleaseSubject).mockResolvedValue({ ...SUBJECT, lifecycleBusy: true });
		expect(await downloadRunnerHandoverBundle({ runnerId: R })).toMatchObject({ ok: false, error: { kind: "conflict" } });
		expect(buildRunnerHandover).not.toHaveBeenCalled();
	});
});

describe("releaseRunnerAction", () => {
	const input = { runnerId: R, confirmRef: "eu-runner", reason: "Our own Terraform runs it now", bundleSha256: DIGEST };

	it("releases with the person as the actor and no approval", async () => {
		expect(await releaseRunnerAction(input)).toEqual({ ok: true, data: { resources: 3 } });
		expect(releaseRunner).toHaveBeenCalledWith("tx", actor, SUBJECT, {
			reason: "Our own Terraform runs it now",
			bundleSha256: DIGEST,
			approvalId: null,
		});
	});

	it("refuses a typed name that is not the runner's", async () => {
		expect(await releaseRunnerAction({ ...input, confirmRef: "other" })).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "confirmation_mismatch" },
		});
		expect(releaseRunner).not.toHaveBeenCalled();
	});

	it("refuses without a reason or a downloaded bundle", async () => {
		expect(await releaseRunnerAction({ ...input, reason: " " })).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(await releaseRunnerAction({ ...input, bundleSha256: "" })).toMatchObject({ ok: false, error: { kind: "validation" } });
	});

	it("an agent-held or scope-limited credential never releases a runner from here", async () => {
		vi.mocked(authorizeDeferred).mockResolvedValue({ ...actor, credential: "agent_in_app" } as never);
		expect(await releaseRunnerAction(input)).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		vi.mocked(authorizeDeferred).mockResolvedValue({ ...actor, ceiling: { scopes: ["destroy"] } } as never);
		expect(await releaseRunnerAction(input)).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(releaseRunner).not.toHaveBeenCalled();
	});

	it("a stale bundle comes back as a conflict with its code", async () => {
		vi.mocked(releaseRunner).mockRejectedValue(new ReleaseRefusedError("stale_bundle", "Download it again."));
		expect(await releaseRunnerAction(input)).toEqual({
			ok: false,
			error: { kind: "conflict", message: "Download it again.", code: "stale_bundle" },
		});
	});
});
