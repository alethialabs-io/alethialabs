// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's release actions (app/server/actions/deletion.ts, #6927): both are bound to the
// addressed organization, need `project:release`, and run only for a person's own session; the
// release also needs the typed `project/environment`, a reason and a downloaded bundle's digest.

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
vi.mock("@/lib/deletion/release", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/deletion/release")>();
	return {
		...real,
		readReleaseSubject: vi.fn(),
		buildHandover: vi.fn(),
		releaseEnvironment: vi.fn(),
	};
});

import { downloadHandoverBundle, releaseEnvironmentAction } from "@/app/server/actions/deletion";
import { recordActivity } from "@/lib/authz/activity";
import { authorizeDeferred, currentActor } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import {
	buildHandover,
	readReleaseSubject,
	ReleaseRefusedError,
	type ReleaseSubject,
	releaseEnvironment,
} from "@/lib/deletion/release";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";

const P = "11111111-1111-4111-8111-111111111111";
const E = "22222222-2222-4222-8222-222222222222";
const DIGEST = "a".repeat(64);
const actor = { userId: "user-1", orgId: "org-1", credential: "session" };
const SUBJECT: ReleaseSubject = {
	projectId: P,
	projectName: "shop",
	environmentId: E,
	environmentName: "prod",
	status: "ACTIVE",
	placementMode: "dedicated",
	iacVersion: "1.4.0",
	cloudIdentityId: "ci-1",
	provider: "aws",
	accountName: "123456789012",
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(currentActor).mockResolvedValue(actor as never);
	vi.mocked(authorizeDeferred).mockResolvedValue(actor as never);
	vi.mocked(readReleaseSubject).mockResolvedValue(SUBJECT);
	vi.mocked(buildHandover).mockResolvedValue({
		bundle: { bytes: new Uint8Array([1, 2, 3]), sha256: DIGEST },
		resources: 47,
		fileName: "shop-prod-handover.tar.gz",
	});
	vi.mocked(releaseEnvironment).mockResolvedValue({ resources: 47 });
});

describe("downloadHandoverBundle", () => {
	it("needs project:release, bound to the org, and records the download", async () => {
		const result = await downloadHandoverBundle({ projectId: P, environmentId: E });
		expect(result).toEqual({
			ok: true,
			data: { fileName: "shop-prod-handover.tar.gz", base64: "AQID", sha256: DIGEST, resources: 47, sizeBytes: 3 },
		});
		expect(assertProjectInActorOrg).toHaveBeenCalledWith(actor, P);
		expect(authorizeDeferred).toHaveBeenCalledWith("release", { type: "project", id: P });
		expect(recordActivity).toHaveBeenCalledWith(actor, "download_handover", { type: "project", id: P }, { resourceName: "shop/prod" });
	});

	it("an operator who may destroy but not release gets nothing", async () => {
		vi.mocked(authorizeDeferred).mockRejectedValue(new ForbiddenError("release", { type: "project", id: P }));
		expect(await downloadHandoverBundle({ projectId: P, environmentId: E })).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(buildHandover).not.toHaveBeenCalled();
	});

	it("a released environment's bundle stays downloadable; one a job holds is refused", async () => {
		vi.mocked(readReleaseSubject).mockResolvedValue({ ...SUBJECT, status: "RELEASED" });
		expect(await downloadHandoverBundle({ projectId: P, environmentId: E })).toMatchObject({ ok: true });
		vi.mocked(readReleaseSubject).mockResolvedValue({ ...SUBJECT, status: "PROVISIONING" });
		expect(await downloadHandoverBundle({ projectId: P, environmentId: E })).toMatchObject({ ok: false, error: { kind: "conflict" } });
	});
});

describe("releaseEnvironmentAction", () => {
	const input = { projectId: P, environmentId: E, confirmRef: "shop/prod", reason: "Moving to our own pipeline", bundleSha256: DIGEST };

	it("releases with the person as both actor and releaser, and no approval", async () => {
		expect(await releaseEnvironmentAction(input)).toEqual({ ok: true, data: { resources: 47 } });
		expect(releaseEnvironment).toHaveBeenCalledWith(
			"tx",
			actor,
			SUBJECT,
			{ reason: "Moving to our own pipeline", bundleSha256: DIGEST, approvalId: null },
			"user-1",
		);
	});

	it("refuses a typed name that is not project/environment", async () => {
		expect(await releaseEnvironmentAction({ ...input, confirmRef: "prod" })).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "confirmation_mismatch" },
		});
		expect(releaseEnvironment).not.toHaveBeenCalled();
	});

	it("refuses without a reason or a downloaded bundle", async () => {
		expect(await releaseEnvironmentAction({ ...input, reason: "  " })).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(await releaseEnvironmentAction({ ...input, bundleSha256: "" })).toMatchObject({ ok: false, error: { kind: "validation" } });
	});

	it("an agent-held or scope-limited credential is never released from here", async () => {
		vi.mocked(authorizeDeferred).mockResolvedValue({ ...actor, credential: "agent_in_app" } as never);
		expect(await releaseEnvironmentAction(input)).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(releaseEnvironment).not.toHaveBeenCalled();
	});

	it("a stale bundle comes back as a conflict with its code", async () => {
		vi.mocked(releaseEnvironment).mockRejectedValue(new ReleaseRefusedError("stale_bundle", "Download it again."));
		expect(await releaseEnvironmentAction(input)).toEqual({
			ok: false,
			error: { kind: "conflict", message: "Download it again.", code: "stale_bundle" },
		});
	});
});
