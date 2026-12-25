// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The blocker list inside a delete's confirmation (components/deletion, #6927): the confirmation is
// blocked while the list loads, fails or holds anything; each row offers only what the reader may
// do, and says why it offers nothing else; and the release dialog cannot release until the handover
// bundle was downloaded in it, a reason given and `project/environment` typed.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeleteBlocker } from "@/lib/deletion/blockers";
import type { DeleteBlockersView } from "@/lib/rpc/procedures/deletion";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	download: vi.fn(),
	release: vi.fn(),
	downloadRunner: vi.fn(),
	releaseRunner: vi.fn(),
	toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/shop/settings/general",
	useSearchParams: () => new URLSearchParams(),
	useParams: () => ({ org: "acme" }),
}));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/app/server/actions/deletion", () => ({
	downloadHandoverBundle: h.download,
	releaseEnvironmentAction: h.release,
	downloadRunnerHandoverBundle: h.downloadRunner,
	releaseRunnerAction: h.releaseRunner,
}));

import { type DeleteBlockersTarget, useDeleteBlockers } from "@/components/deletion/delete-blockers";
import { ReleaseDialog } from "@/components/deletion/release-dialog";

const P = "11111111-1111-4111-8111-111111111111";
const E = "22222222-2222-4222-8222-222222222222";
const R = "44444444-4444-4444-8444-444444444444";

/** An environment blocker on project `shop`. */
function env(name: string, over: Partial<Extract<DeleteBlocker, { kind: "environment" }>> = {}): DeleteBlocker {
	return {
		kind: "environment",
		ref: `shop/${name}`,
		projectId: P,
		projectName: "shop",
		projectSlug: "shop",
		environmentId: `${E.slice(0, -4)}${name.slice(0, 4).padEnd(4, "0")}`,
		environmentName: name,
		status: "ACTIVE",
		resources: 47,
		cloudIdentityId: null,
		resolve: ["destroy", "release"],
		...over,
	};
}

/** A runner Alethia deployed, still holding resources. */
const RUNNER: DeleteBlocker = {
	kind: "runner",
	ref: "eu-runner",
	runnerId: R,
	runnerName: "eu-runner",
	resources: 3,
	cloudIdentityId: null,
	resolve: ["destroy", "release"],
};

/** Renders the hook's gate and blocked flag for `target`. */
function Harness({ target }: { target: DeleteBlockersTarget }) {
	const { gate, blocked } = useDeleteBlockers(target, true, "project");
	return (
		<div>
			<span data-testid="blocked">{String(blocked)}</span>
			{gate}
		</div>
	);
}

/** A fresh client around `ui`. */
function withClient(ui: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

/** Serves `view` as the blocker read; no runner permissions unless given. */
function serve(view: Omit<DeleteBlockersView, "subjectId" | "runnerMay"> & Partial<Pick<DeleteBlockersView, "runnerMay">>) {
	h.handlers["deletion.blockers"] = async () => ({ subjectId: P, runnerMay: {}, ...view });
}

beforeEach(() => {
	vi.clearAllMocks();
	for (const key of Object.keys(h.handlers)) delete h.handlers[key];
});

describe("useDeleteBlockers", () => {
	it("blocks while the list loads, then unblocks when nothing blocks", async () => {
		serve({ blockers: [], may: {} });
		withClient(<Harness target={{ kind: "project", projectId: P }} />);
		expect(screen.getByTestId("blocked").textContent).toBe("true");
		await waitFor(() => expect(screen.getByTestId("blocked").textContent).toBe("false"));
		expect(screen.getByText(/Nothing blocks this/)).toBeTruthy();
	});

	it("blocks when the list cannot be read", async () => {
		h.handlers["deletion.blockers"] = async () => {
			throw new Error("down");
		};
		withClient(<Harness target={{ kind: "project", projectId: P }} />);
		await screen.findByText(/Could not check what blocks this project/);
		expect(screen.getByTestId("blocked").textContent).toBe("true");
	});

	it("an owner sees Release; a running job offers only its page", async () => {
		serve({
			blockers: [env("prod"), env("staging", { status: "PROVISIONING", resources: null, resolve: ["wait"] })],
			may: { [P]: { destroy: true, release: true } },
		});
		withClient(<Harness target={{ kind: "project", projectId: P }} />);
		await screen.findByText("shop/prod");
		expect(screen.getByTestId("blocked").textContent).toBe("true");
		expect(screen.getByRole("button", { name: "Release prod" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Release staging" })).toBeNull();
		expect(screen.getByText(/cannot be released or destroyed until the job finishes/)).toBeTruthy();
	});

	it("an operator may destroy and is told why release is not offered", async () => {
		serve({ blockers: [env("prod")], may: { [P]: { destroy: true, release: false } } });
		withClient(<Harness target={{ kind: "project", projectId: P }} />);
		await screen.findByText("shop/prod");
		expect(screen.queryByRole("button", { name: "Release prod" })).toBeNull();
		expect(screen.getByText(/Releasing needs the Release environments permission on shop/)).toBeTruthy();
	});

	it("Destroy … from its page opens the environment's settings, where Destroy is (#9286)", async () => {
		const prod = env("prod");
		serve({ blockers: [prod], may: { [P]: { destroy: true, release: false } } });
		withClient(<Harness target={{ kind: "project", projectId: P }} />);
		const link = await screen.findByRole("link", { name: "Destroy prod from its page" });
		const id = prod.kind === "environment" ? prod.environmentId : "";
		expect(link.getAttribute("href")).toMatch(new RegExp(`/shop/architecture\\?environment_id=${id}&card=env-settings$`));
	});

	it("without destroy, the row only opens the environment and promises nothing", async () => {
		const prod = env("prod");
		serve({ blockers: [prod], may: { [P]: { destroy: false, release: false } } });
		withClient(<Harness target={{ kind: "project", projectId: P }} />);
		const link = await screen.findByRole("link", { name: "Open environment" });
		const id = prod.kind === "environment" ? prod.environmentId : "";
		expect(link.getAttribute("href")).toMatch(new RegExp(`/shop/architecture\\?environment_id=${id}$`));
	});

	it("a viewer sees the list and is told it can resolve none of it", async () => {
		serve({ blockers: [env("prod")], may: { [P]: { destroy: false, release: false } } });
		withClient(<Harness target={{ kind: "project", projectId: P }} />);
		expect(await screen.findByText(/needs permissions your role does not have/)).toBeTruthy();
	});

	it("an owner releases a deployed runner from its row (#9932); Runners stays linked for a destroy", async () => {
		const user = userEvent.setup();
		serve({ blockers: [RUNNER], may: {}, runnerMay: { [R]: { destroy: true, release: true } } });
		withClient(<Harness target={{ kind: "organization" }} />);
		await screen.findByText("eu-runner");
		expect(screen.getByText(/Destroy it from Runners, or release it/)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open runners" }).getAttribute("href")).toMatch(/\/runners$/);
		await user.click(screen.getByRole("button", { name: "Release runner" }));
		expect(await screen.findByText("Release runner eu-runner")).toBeTruthy();
	});

	it("someone who may destroy a runner but not release it is told why Release is not offered", async () => {
		serve({ blockers: [RUNNER], may: {}, runnerMay: { [R]: { destroy: true, release: false } } });
		withClient(<Harness target={{ kind: "organization" }} />);
		await screen.findByText("eu-runner");
		expect(screen.queryByRole("button", { name: "Release runner" })).toBeNull();
		expect(screen.getByText(/Releasing eu-runner needs the Release runners permission/)).toBeTruthy();
	});

	it("a viewer sees a runner row and is told it can resolve none of it", async () => {
		serve({ blockers: [RUNNER], may: {} });
		withClient(<Harness target={{ kind: "organization" }} />);
		await screen.findByText("eu-runner");
		expect(screen.queryByRole("button", { name: "Release runner" })).toBeNull();
		expect(screen.getByText(/Destroying or releasing eu-runner needs permissions your role does not have/)).toBeTruthy();
	});
});

describe("ReleaseDialog", () => {
	const DIGEST = "9c1e".padEnd(60, "0") + "a07b";

	it("releases only after the bundle was downloaded here, with the reason and the typed name", async () => {
		const user = userEvent.setup();
		const createObjectURL = vi.fn(() => "blob:x");
		Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
		h.download.mockResolvedValue({
			ok: true,
			data: { fileName: "shop-prod-handover.tar.gz", base64: "AQID", sha256: DIGEST, resources: 47, sizeBytes: 3 },
		});
		h.release.mockResolvedValue({ ok: true, data: { resources: 47 } });
		withClient(
			<ReleaseDialog
				open
				onOpenChange={() => {}}
				target={{ kind: "environment", projectId: P, environmentId: E, ref: "shop/prod" }}
				resources={47}
			/>,
		);
		const releaseButton = screen.getByRole("button", { name: "Release prod" });
		expect(releaseButton.hasAttribute("disabled")).toBe(true);

		await user.click(screen.getByRole("button", { name: "Download" }));
		await screen.findByText(/sha256 9c1e…a07b/);
		expect(createObjectURL).toHaveBeenCalled();

		await user.type(screen.getByRole("textbox", { name: /Say why/ }), "Moving to our own pipeline");
		await user.click(screen.getByRole("checkbox"));
		await user.type(screen.getByRole("textbox", { name: /to confirm/ }), "shop/prod");
		await user.click(screen.getByRole("button", { name: "Release prod" }));

		await waitFor(() =>
			expect(h.release).toHaveBeenCalledWith({
				projectId: P,
				environmentId: E,
				confirmRef: "shop/prod",
				reason: "Moving to our own pipeline",
				bundleSha256: DIGEST,
			}),
		);
	});

	it("does not release with the wrong name typed", async () => {
		const user = userEvent.setup();
		Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() });
		h.download.mockResolvedValue({
			ok: true,
			data: { fileName: "b.tar.gz", base64: "AQID", sha256: DIGEST, resources: 47, sizeBytes: 3 },
		});
		withClient(
			<ReleaseDialog
				open
				onOpenChange={() => {}}
				target={{ kind: "environment", projectId: P, environmentId: E, ref: "shop/prod" }}
				resources={47}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Download" }));
		await screen.findByText(/sha256/);
		await user.type(screen.getByRole("textbox", { name: /Say why/ }), "r");
		await user.click(screen.getByRole("checkbox"));
		await user.type(screen.getByRole("textbox", { name: /to confirm/ }), "prod");
		await user.click(screen.getByRole("button", { name: "Release prod" }));
		await screen.findByText("Type shop/prod exactly to confirm");
		expect(h.release).not.toHaveBeenCalled();
	});
});

describe("ReleaseDialog — a runner (#9932)", () => {
	const DIGEST = "5d2f".padEnd(60, "0") + "e11a";

	it("downloads the runner's bundle, then releases it with the reason and its typed name", async () => {
		const user = userEvent.setup();
		Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() });
		h.downloadRunner.mockResolvedValue({
			ok: true,
			data: { fileName: "eu-runner-runner-handover.tar.gz", base64: "AQID", sha256: DIGEST, resources: 3, sizeBytes: 3 },
		});
		h.releaseRunner.mockResolvedValue({ ok: true, data: { resources: 3 } });
		withClient(
			<ReleaseDialog open onOpenChange={() => {}} target={{ kind: "runner", runnerId: R, ref: "eu-runner" }} resources={3} />,
		);
		expect(screen.getByText("Release runner eu-runner")).toBeTruthy();
		const releaseButton = screen.getByRole("button", { name: "Release eu-runner" });
		expect(releaseButton.hasAttribute("disabled")).toBe(true);

		await user.click(screen.getByRole("button", { name: "Download" }));
		await screen.findByText(/sha256 5d2f…e11a/);
		expect(h.downloadRunner).toHaveBeenCalledWith({ runnerId: R });
		expect(h.download).not.toHaveBeenCalled();

		await user.type(screen.getByRole("textbox", { name: /Say why/ }), "Our own Terraform runs it now");
		await user.click(screen.getByRole("checkbox"));
		await user.type(screen.getByRole("textbox", { name: /to confirm/ }), "eu-runner");
		await user.click(screen.getByRole("button", { name: "Release eu-runner" }));

		await waitFor(() =>
			expect(h.releaseRunner).toHaveBeenCalledWith({
				runnerId: R,
				confirmRef: "eu-runner",
				reason: "Our own Terraform runs it now",
				bundleSha256: DIGEST,
			}),
		);
		expect(h.release).not.toHaveBeenCalled();
	});
});
