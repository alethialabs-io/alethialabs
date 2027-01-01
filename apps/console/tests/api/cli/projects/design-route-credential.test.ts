// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// POST /api/cli/projects/:id/design (`alethia apply`) and a credential in provider_config (#5565).
// The refusal is the caller's input being wrong, so it is a 400 carrying the refusal — not the 500
// an unexpected server error gets. Both the applied and the staged mode answer the same way.

import { beforeEach, describe, expect, it, vi } from "vitest";

// The management-mode gate is not this file's subject (tests/lib/management-mode/ drives it): every
// project here is UI-managed, so the gate lets each write through.
vi.mock("@/lib/management-mode/gate", () => ({
	assertComponentWritable: vi.fn(async () => {}),
	guardComponentWrite: vi.fn(async () => {}),
}));

vi.mock("@/app/server/actions/projects", () => ({
	updateProjectDesign: vi.fn(),
	getProjectAsFormData: vi.fn(),
}));
vi.mock("@/app/server/actions/staged-changes", () => ({ stageChanges: vi.fn() }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: vi.fn((_actor: unknown, fn: () => unknown) => fn()),
}));
// The addressed-project check (lib/cli/project-access.ts) asks the PDP about the resolved project;
// this file is not about that decision, so it allows.
// tests/integration/cli-project-routes-addressed.test.ts drives the real one.
vi.mock("@/lib/authz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz")>()),
	getPdp: () => ({ can: async () => ({ allowed: true }) }),
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: vi.fn() }));
vi.mock("@/lib/cli/resolve-project", () => ({
	resolveCliProject: vi.fn(),
	resolveCliWriteEnvironment: vi.fn(),
}));
// The design document's own validation is not what this pins; it accepts the body as given.
vi.mock("@/lib/validations/project-form.schema", () => ({
	projectFormSchema: { safeParse: (raw: unknown) => ({ success: true, data: raw }) },
}));

import { POST } from "@/app/api/cli/projects/[id]/design/route";
import { updateProjectDesign } from "@/app/server/actions/projects";
import { stageChanges } from "@/app/server/actions/staged-changes";
import { CredentialKnobRefusedError } from "@/lib/cloud-providers/credential-knobs";
import { DataServiceLimitRefusedError } from "@/lib/cloud-providers/data-service-limits-store";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProject, resolveCliWriteEnvironment } from "@/lib/cli/resolve-project";

const REFUSAL = new CredentialKnobRefusedError(
	'provider_config cannot hold a credential, because Alethia would store it in plaintext (secret "api-key": value).',
	'secret "api-key": value',
);

/** Calls the route as `alethia apply` would. */
function post(query = "") {
	return POST(
		new Request(`https://console.local/api/cli/projects/shop/design${query}`, {
			method: "POST",
			body: JSON.stringify({ secrets: [{ name: "api-key", provider_config: { value: "hunter2" } }] }),
		}),
		{ params: Promise.resolve({ id: "shop" }) },
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorizeCli).mockResolvedValue({
		actor: { userId: "user-1", orgId: "org-1" },
		credential: "session",
		orgScope: ["org-1"],
	} as never);
	vi.mocked(resolveCliProject).mockResolvedValue({ id: "p1" } as never);
	vi.mocked(resolveCliWriteEnvironment).mockResolvedValue({ ok: true, id: "env-1", name: "prod" });
});

describe("POST /api/cli/projects/:id/design — a credential refusal", () => {
	it("is a 400 with the refusal when applied", async () => {
		vi.mocked(updateProjectDesign).mockRejectedValue(REFUSAL);
		const res = await post();
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error).toContain('secret "api-key": value');
		expect(JSON.stringify(body)).not.toContain("hunter2");
	});

	it("is a 400 when staged", async () => {
		vi.mocked(stageChanges).mockRejectedValue(REFUSAL);
		expect((await post("?stage")).status).toBe(400);
	});

	it("an unexpected error is still a 500", async () => {
		vi.mocked(updateProjectDesign).mockRejectedValue(new Error("connection reset"));
		expect((await post()).status).toBe(500);
	});
});

// A second database or cache on a cloud whose template builds only the first is the caller's design,
// refused before anything is written: a 400 with the sentence, in both modes.
describe("POST /api/cli/projects/:id/design — one database per environment", () => {
	const LIMIT = new DataServiceLimitRefusedError(
		'database "billing"',
		"AWS supports one database per environment today, so this database would not be built. Keep one database in this environment.",
	);

	it("is a 400 with the sentence when applied", async () => {
		vi.mocked(updateProjectDesign).mockRejectedValue(LIMIT);
		const res = await post();
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe(LIMIT.message);
	});

	it("is a 400 when staged", async () => {
		vi.mocked(stageChanges).mockRejectedValue(LIMIT);
		expect((await post("?stage")).status).toBe(400);
	});
});

// The Design history's surface (#10694): a CLI device login is bound as a plain `session`, so the
// credential cannot say "cli" — the route says it.
describe("POST /api/cli/projects/:id/design — the surface it records", () => {
	it("a device-login (session) apply is written as the CLI", async () => {
		vi.mocked(updateProjectDesign).mockResolvedValue({ success: true });
		await post();
		expect(updateProjectDesign).toHaveBeenCalledWith("p1", "env-1", expect.anything(), { surface: "cli" });
	});
});
