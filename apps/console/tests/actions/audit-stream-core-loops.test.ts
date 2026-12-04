// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E8: the loop registry core hands the enterprise module (`CoreContext.loops`). The audit-stream
// delivery worker registers itself and runs every pass through it, so /api/health reports the loop
// like every other in-process one. These drive the real loader with a stubbed package that keeps the
// `core` it is given, then use `core.loops` and read the registry it wrote to.

import { describe, expect, it, vi } from "vitest";
import type { CoreContext } from "@/lib/enterprise";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})) }));

/** The core the stubbed package was registered with. */
const captured = vi.hoisted(() => {
	const box: { core: CoreContext | null } = { core: null };
	return box;
});

vi.mock("node:module", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:module")>();
	const pkg = {
		register: (core: CoreContext) => {
			captured.core = core;
			return {};
		},
	};
	const createRequire = () => () => pkg;
	return { ...actual, default: { ...actual, createRequire }, createRequire };
});

describe("CoreContext.loops", () => {
	it("registers the worker's loop and supervises its passes in the console's registry", async () => {
		vi.stubEnv("ALETHIA_EDITION", "enterprise");
		const { getEnterprise } = await import("@/lib/enterprise");
		getEnterprise();
		const core = captured.core;
		if (!core) throw new Error("the stubbed package was not registered");

		await core.loops.register("audit-stream-test", { intervalMs: 5_000, degradedMultiplier: 36 });
		expect(await core.loops.supervise("audit-stream-test", async () => ({ claimed: 2 }))).toEqual({ claimed: 2 });
		expect(
			await core.loops.supervise("audit-stream-test", async () => {
				throw new Error("a pass failed");
			}),
		).toBeUndefined();

		const { getLoopHeartbeats } = await import("@/lib/observability/heartbeats");
		const beat = getLoopHeartbeats().find((hb) => hb.id === "audit-stream-test");
		expect(beat).toMatchObject({
			intervalMs: 5_000,
			degradedMultiplier: 36,
			runs: 2,
			failures: 1,
			lastError: "a pass failed",
		});
		vi.unstubAllEnvs();
	});
});
