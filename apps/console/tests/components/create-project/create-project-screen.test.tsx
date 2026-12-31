// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6843 — the one-screen create. What the issue asks, one test each:
//   - a connected account is selected without a click, and the name is filled in;
//   - the four offered clouds are shown, and a connected cloud that is not offered is said, not offered;
//   - connecting a cloud in place selects it;
//   - Create is disabled with a reason while a scan runs;
//   - a refusal carries a field: the name when the name is at fault, the cloud account when it is;
//   - a reload keeps the starting point, the name and the cloud;
//   - Create lands on the canvas through `canvasHandoffHref`, with the seed, and cannot be pressed twice.
// Describe it (create-project SPEC §1 DESCRIBE): Create is blocked until Fill in; a fill names the
// project, sets a region from the description and attaches its proposal; Undo restores the form.
// #6873 (GIT-A2) — an import is a list of repositories, and Create attaches their proposal:
//   - Create is ENABLED while scans run, and attaches the proposal to the new project;
//   - a failed scan blocks Create, named, until it is scanned again or removed;
//   - picking a repository adds it and scans it; the same one twice is refused here, a server refusal
//     is said in place and adds nothing;
//   - no cloud account does not block an import; the proposal is attached unpriced;
//   - each account carries the proposal's price, and the Estimate says it;
//   - a reload keeps the list.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import type { AccountPrice, RepoScan, ScansComparison } from "@/components/create-project/use-create-project-reads";
import type { ProposalView } from "@/lib/proposals/contract";
import type { ConnectedAccount } from "@/lib/projects/connected-account";
import { orpc } from "@/lib/rpc/client";

vi.mock("@/lib/wizard/location", async () => {
	const harness = await import("@/tests/components/support/submit-wizard-harness");
	return { useWizardEnvironment: harness.useTestWizardEnvironment };
});

const {
	push,
	page,
	tryCreateProject,
	attachScanProposal,
	attachDescribedProposal,
	checkDescribedProposal,
	startRepoScan,
	proposeCreate,
	toastError,
	connect,
	reads,
} = vi.hoisted(() => ({
	push: vi.fn(),
	page: { search: "" },
	tryCreateProject: vi.fn(),
	attachScanProposal: vi.fn(),
	attachDescribedProposal: vi.fn(),
	checkDescribedProposal: vi.fn(),
	startRepoScan: vi.fn(),
	proposeCreate: vi.fn(),
	toastError: vi.fn(),
	connect: {
		onConnected: null as ((account: ConnectedAccount) => void) | null,
		openConnect: vi.fn(async () => undefined),
	},
	reads: {
		scans: new Map<string, RepoScan>(),
		proposal: undefined as ProposalView | null | undefined,
		prices: new Map<string, AccountPrice>(),
		comparison: { status: "PRICING" } as ScansComparison,
		availability: undefined as { available: boolean; slug: string } | undefined,
	},
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/new",
	useSearchParams: () => new URLSearchParams(page.search),
}));
vi.mock("@/app/server/actions/projects", () => ({
	tryCreateProject: (...args: unknown[]) => tryCreateProject(...args),
}));
vi.mock("@/app/server/actions/proposals", () => ({
	attachScanProposalAction: (...args: unknown[]) => attachScanProposal(...args),
	attachDescribedProposalAction: (...args: unknown[]) => attachDescribedProposal(...args),
	checkDescribedProposalAction: (...args: unknown[]) => checkDescribedProposal(...args),
}));
vi.mock("@/app/server/actions/scanner", () => ({
	startRepoScan: (...args: unknown[]) => startRepoScan(...args),
	proposeCreate: (...args: unknown[]) => proposeCreate(...args),
}));
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args), success: vi.fn() } }));
vi.mock("@/components/cloud-connect/use-cloud-connect", () => ({
	useCloudConnect: (args: { onConnected?: (account: ConnectedAccount) => void }) => {
		connect.onConnected = args.onConnected ?? null;
		return { openConnect: connect.openConnect, dialog: null };
	},
}));
vi.mock("@/components/create-project/use-create-project-reads", () => ({
	useRepoScans: (jobIds: readonly string[]) => ({
		scans: new Map<string, RepoScan>(
			jobIds.map((id): [string, RepoScan] => [id, reads.scans.get(id) ?? { status: "SCANNING", jobStatus: null }]),
		),
		retry: vi.fn(),
	}),
	useScansProposal: (_jobIds: readonly string[], enabled: boolean) => (enabled ? reads.proposal : undefined),
	useScansComparison: () => reads.comparison,
	useAccountPrices: (proposalId: string | null) => (proposalId === null ? new Map() : reads.prices),
	useNameAvailability: (_name: string, enabled: boolean) => ({
		availability: enabled ? reads.availability : undefined,
		checking: false,
		failed: false,
	}),
	useLinkedGitProviders: () => ({ data: [] }),
}));
// The picker, as a button per repository: what the real list hands back when Import is pressed.
vi.mock("@/components/create-project/repo-picker", () => ({
	RepoPicker: ({ onImport }: { onImport: (url: string, ref: string) => void }) => (
		<div>
			<button type="button" onClick={() => onImport("https://github.com/acme/shop-api", "main")}>
				Pick shop-api
			</button>
			<button type="button" onClick={() => onImport("https://github.com/acme/shop-web", "main")}>
				Pick shop-web
			</button>
		</div>
	),
}));

const { CreateProjectScreen } = await import("@/components/create-project/create-project-screen");
const { resetTestPage } = await import("@/tests/components/support/submit-wizard-harness");

const HZ = "11111111-1111-4111-8111-111111111111";
const NEW_AWS = "22222222-2222-4222-8222-222222222222";
const AZ = "33333333-3333-4333-8333-333333333333";
const JOB = "00000000-0000-4000-8000-0000000000aa";
const JOB_WEB = "00000000-0000-4000-8000-0000000000bb";
const JOB_AGAIN = "00000000-0000-4000-8000-0000000000cc";
const PROPOSAL = "00000000-0000-4000-8000-0000000000dd";

/** A cloud connector; `accounts` empty means not connected. */
function cloud(slug: string, name: string, accounts: ConnectorWithConnection["accounts"] = []) {
	return {
		id: `c-${slug}`,
		slug,
		name,
		category: "cloud",
		connected: (accounts ?? []).length > 0,
		connection_details: null,
		group: "clouds",
		accounts,
	};
}

/** The connectors list: Hetzner connected, the other offered clouds not, and DigitalOcean connected but not offered. */
const INTEGRATIONS = [
	cloud("aws", "Amazon Web Services"),
	cloud("gcp", "Google Cloud"),
	cloud("azure", "Microsoft Azure"),
	cloud("alibaba", "Alibaba Cloud"),
	cloud("hetzner", "Hetzner", [{ identityId: HZ, name: "hz-main", status: "connected" }]),
	cloud("digitalocean", "DigitalOcean", [{ identityId: "x", name: "do", status: "connected" }]),
];

/** Renders the screen; returns its query client. */
function renderScreen(
	options: {
		integrations?: unknown[];
		initialSource?: "blank" | "standard" | null;
		client?: QueryClient;
		/** What the refusal's re-check of the name answers. */
		nameTaken?: boolean;
		/** What each account's region read answers; an account not named here reports nothing. */
		regions?: Record<string, { homeRegion: string | null; unavailable: string[] }>;
		/** Whether the viewer may connect accounts (default: yes). */
		canManage?: boolean;
		/** Set when the organization is read-only. */
		readOnlyOrg?: string;
	} = {},
) {
	const client =
		options.client ??
		new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } } });
	client.setQueryData([...orpc.workspace.projects.queryKey()], []);
	// Each account's region read, answered here rather than over the network.
	for (const identityId of [HZ, NEW_AWS, AZ, ...Object.keys(options.regions ?? {})]) {
		const answer = options.regions?.[identityId] ?? { homeRegion: null, unavailable: [] };
		client.setQueryData(orpc.connectors.regionAvailability.queryKey({ input: { identityId } }), { identityId, provider: null, ...answer });
	}
	// The re-check a refusal makes of the name, answered here rather than over the network.
	if (!vi.isMockFunction(client.fetchQuery)) {
		vi.spyOn(client, "fetchQuery").mockResolvedValue({ available: !options.nameTaken, slug: "my-first-project" });
	}
	const utils = render(
		<QueryClientProvider client={client}>
			<CreateProjectScreen
				orgSlug="acme"
				offered={["aws", "gcp", "azure", "alibaba", "hetzner"]}
				integrations={(options.integrations ?? INTEGRATIONS) as unknown as ConnectorWithConnection[]}
				canManage={options.canManage ?? true}
				managers={options.canManage === false ? ["Dana Okoye", "Rafael Costa"] : []}
				awsSetup={null}
				gcpSetup={null}
				azureSetup={null}
				byoHelmEnabled={false}
				byoIacEnabled={false}
				providerAvailability={{ github: true, gitlab: false, bitbucket: false }}
				initialSource={options.initialSource ?? null}
				readOnlyOrg={options.readOnlyOrg ?? null}
			/>
		</QueryClientProvider>,
	);
	return { client, ...utils };
}

/** The Create button, once the form has read its draft (until then the form is drawn inert and busy). */
async function createButton() {
	const button = await screen.findByRole("button", { name: "Create project" });
	await waitFor(() => expect(document.querySelector('form[aria-busy="true"]')).toBeNull());
	return button;
}

beforeEach(() => {
	window.sessionStorage.clear();
	vi.clearAllMocks();
	resetTestPage();
	page.search = "";
	reads.scans = new Map();
	reads.proposal = undefined;
	reads.prices = new Map();
	reads.comparison = { status: "PRICING" };
	reads.availability = undefined;
	connect.onConnected = null;
});

describe("CreateProjectScreen — what it works out", () => {
	// Beta run 12-22: an Azure connection scoped to a resource group in Sweden Central opened on West
	// Europe ("nearest to you"), which that subscription cannot use. The account's own region wins, and
	// a region it cannot use is never the start.
	it("starts an Azure account on its resource group's region, never on one it cannot use", async () => {
		tryCreateProject.mockResolvedValue({ ok: true, project: { id: "p1", slug: "my-first-project" } });
		const user = userEvent.setup();
		renderScreen({
			integrations: [cloud("azure", "Microsoft Azure", [{ identityId: AZ, name: "az-beta", status: "connected" }])],
			regions: { [AZ]: { homeRegion: "swedencentral", unavailable: ["westeurope"] } },
		});
		await createButton();
		await waitFor(() => expect(screen.getByText("Where this account's resource group is")).toBeInTheDocument());
		await user.click(screen.getByRole("button", { name: "Create project" }));
		await waitFor(() => expect(tryCreateProject).toHaveBeenCalledTimes(1));
		const [input] = tryCreateProject.mock.calls[0] ?? [];
		expect(input.project.cloud_identity_id).toBe(AZ);
		expect(input.project.region).toBe("swedencentral");
	});

	it("selects the connected account without a click and fills in the name", async () => {
		renderScreen();
		await createButton();
		expect(screen.getByRole("radio", { name: /hz-main/ })).toBeChecked();
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveValue("my-first-project");
		expect(screen.getByRole("radio", { name: /Standard/ })).toBeChecked();
	});

	it("lists only connected accounts: no cloud without one, nothing for a cloud this release does not offer", async () => {
		renderScreen();
		await createButton();
		const accounts = screen.getAllByRole("radio").filter((radio) => radio.getAttribute("name") === "cloud-account");
		expect(accounts.map((radio) => radio.getAttribute("value"))).toEqual([HZ]);
		expect(screen.queryByText(/DigitalOcean/)).toBeNull();
		expect(screen.queryByText(/Not connected/)).toBeNull();
	});

	it("says in the footer what Create will make, before it is pressed", async () => {
		renderScreen();
		await createButton();
		const summary = document.querySelector('[data-slot="create-summary"]');
		expect(summary?.textContent).toMatch(/^Creates my-first-project with one environment, production, on hz-main in \S+\.$/);
		expect(screen.getByText("Nothing is provisioned until you plan and deploy from Architecture.")).toBeInTheDocument();
	});

	it("says a blank project is an empty Architecture", async () => {
		renderScreen({ initialSource: "blank" });
		await createButton();
		expect(document.querySelector('[data-slot="create-summary"]')?.textContent).toBe(
			"Creates my-first-project, an empty Architecture with one environment, production.",
		);
	});

	it("asks nothing about a cloud for a blank project", async () => {
		renderScreen({ initialSource: "blank" });
		await createButton();
		expect(screen.queryAllByRole("radio").filter((radio) => radio.getAttribute("name") === "cloud-account")).toEqual([]);
	});
});

describe("CreateProjectScreen — a read-only organization", () => {
	it("says why nothing can be created, keeps the fields readable and never submits", async () => {
		const user = userEvent.setup();
		renderScreen({ readOnlyOrg: "Acme Cloud" });
		const button = await createButton();
		expect(
			screen.getByText("Acme Cloud is read-only until its plan is renewed, so nothing can be created."),
		).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Project name" }).closest("[inert]")).not.toBeNull();
		expect(document.querySelector('[data-slot="create-blocked"]')).toHaveTextContent("Acme Cloud is read-only until its plan is renewed.");
		await user.click(button);
		expect(tryCreateProject).not.toHaveBeenCalled();
	});
});

describe("CreateProjectScreen — connecting in place", () => {
	it("with no account, offers Connect per cloud and selects the account the modal hands back", async () => {
		const user = userEvent.setup();
		renderScreen({ integrations: INTEGRATIONS.filter((i) => i.slug !== "hetzner") });
		await createButton();
		expect(screen.getByText("No cloud account connected yet")).toBeInTheDocument();
		expect(screen.getByText(/Chosen with the account/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Connect AWS" }));
		expect(connect.openConnect).toHaveBeenCalledTimes(1);
		act(() => {
			connect.onConnected?.({ identityId: NEW_AWS, provider: "aws" } as ConnectedAccount);
		});
		await waitFor(() => expect(screen.getByRole("radio", { name: /AWS account/ })).toBeChecked());
		expect(screen.queryByText("No cloud account connected yet")).toBeNull();
	});

	it("tells a viewer who may not connect which people can, and keeps Create available", async () => {
		renderScreen({ integrations: INTEGRATIONS.filter((i) => i.slug !== "hetzner"), canManage: false });
		const create = await createButton();
		expect(screen.getByText(/Only owners and admins can connect one: Dana Okoye or Rafael Costa\./)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^Connect / })).toBeNull();
		expect(create).toBeEnabled();
	});
});

describe("CreateProjectScreen — account health", () => {
	const SANDBOX = "44444444-4444-4444-8444-444444444444";
	const BROKEN = "55555555-5555-4555-8555-555555555555";
	const CHECKING = "66666666-6666-4666-8666-666666666666";
	const MIXED = [
		cloud("aws", "Amazon Web Services", [
			{ identityId: NEW_AWS, name: "Acme — AWS Production", label: "482913005711", status: "connected" },
			{
				identityId: SANDBOX,
				name: "Acme — AWS Sandbox",
				status: "degraded",
				missingPermissions: ["iam:CreateServiceLinkedRole", "eks:CreateAccessEntry"],
			},
		]),
		cloud("azure", "Microsoft Azure", [{ identityId: BROKEN, name: "Acme — Azure", status: "failed", lastError: "The federated credential was refused." }]),
		cloud("gcp", "Google Cloud", [{ identityId: CHECKING, name: "Acme — GCP Data", status: "testing" }]),
	];

	it("lets a degraded account be chosen and says what is missing; a failing or checking one cannot be", async () => {
		const user = userEvent.setup();
		renderScreen({ integrations: MIXED });
		await createButton();
		const sandbox = screen.getByRole("radio", { name: /AWS Sandbox/ });
		expect(sandbox).toBeEnabled();
		expect(sandbox).toHaveAccessibleDescription(
			/2 permissions missing: iam:CreateServiceLinkedRole, eks:CreateAccessEntry\. You can create and plan; deploy needs them\./,
		);
		expect(screen.getByRole("radio", { name: /Acme — Azure/ })).toBeDisabled();
		expect(screen.getByRole("radio", { name: /Acme — Azure/ })).toHaveAccessibleDescription(/The federated credential was refused\./);
		expect(screen.getByRole("radio", { name: /GCP Data/ })).toBeDisabled();
		expect(screen.getByText("Checking the account. This takes about 30 seconds.")).toBeInTheDocument();
		expect(screen.getByText("Missing permissions")).toBeInTheDocument();
		expect(screen.getByText("Failing")).toBeInTheDocument();
		expect(screen.getByText("Checking")).toBeInTheDocument();
		expect(screen.getAllByRole("link", { name: /Grant them|Fix in Connectors/ }).map((a) => a.getAttribute("href"))).toEqual([
			"/acme/~/connectors",
			"/acme/~/connectors",
		]);

		await user.click(sandbox);
		expect(sandbox).toBeChecked();
	});

	it("never starts on an account that cannot be chosen", async () => {
		renderScreen({ integrations: [MIXED[1], MIXED[2]] });
		await createButton();
		for (const radio of screen.getAllByRole("radio").filter((r) => r.getAttribute("name") === "cloud-account")) {
			expect(radio).not.toBeChecked();
		}
	});
});

describe("CreateProjectScreen — an import", () => {
	/** The Create button as it is now (the footer re-renders it as its reason changes). */
	const createNow = () => screen.getByRole("button", { name: "Create project" });

	/** Opens the screen on the Repository tile and adds shop-api (its scan answers `job`). */
	async function importShopApi(user: ReturnType<typeof userEvent.setup>, job = JOB) {
		startRepoScan.mockResolvedValueOnce({ ok: true, data: { jobId: job } });
		await user.click(screen.getByRole("radio", { name: "Repository" }));
		await user.click(screen.getByRole("button", { name: "Pick shop-api" }));
		await waitFor(() => expect(screen.getByRole("list", { name: "Repositories" })).toBeInTheDocument());
	}

	it("keeps Create ENABLED while the scan runs, and attaches the proposal to the new project", async () => {
		tryCreateProject.mockResolvedValue({ ok: true, project: { id: "p1", slug: "shop-api" } });
		attachScanProposal.mockResolvedValue({ ok: true, data: { ok: true, proposal_id: PROPOSAL } });
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await importShopApi(user);
		expect(startRepoScan).toHaveBeenCalledWith({ repoUrl: "https://github.com/acme/shop-api", ref: "main" });
		expect(screen.getByText("acme/shop-api")).toBeInTheDocument();
		expect(screen.getByText("Usually under a minute.")).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveValue("shop-api");
		expect(screen.getByText("Named after acme/shop-api")).toBeInTheDocument();
		expect(createNow()).toBeEnabled();

		await user.click(createNow());
		await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
		const [input] = tryCreateProject.mock.calls[0] ?? [];
		// Nothing the scan found is inlined: an empty project on the chosen account.
		expect(input.project.cloud_identity_id).toBe(HZ);
		expect(input.cluster.instance_types).toEqual([]);
		// The server places it where the project says it runs: the screen sends identifiers only.
		expect(attachScanProposal).toHaveBeenCalledWith({ project_id: "p1", scan_job_ids: [JOB] });
		expect(push).toHaveBeenCalledWith(`/acme/shop-api/architecture?seed=v1.proposal.${PROPOSAL}`);
	});

	it("still lands on the new project's canvas when the attach fails, with the seed that offers to attach again", async () => {
		tryCreateProject.mockResolvedValue({ ok: true, project: { id: "p1", slug: "shop-api" } });
		attachScanProposal.mockResolvedValue({ ok: true, data: { ok: false, reason: "not_found" } });
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await importShopApi(user);
		await user.click(screen.getByRole("button", { name: "Create project" }));
		await waitFor(() => expect(push).toHaveBeenCalledWith(`/acme/shop-api/architecture?seed=v1.attach.${JOB}`));
	});

	it("blocks Create on a failed scan, naming it, until it is scanned again", async () => {
		reads.scans.set(JOB, { status: "FAILED", jobStatus: "FAILED" });
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await importShopApi(user);
		expect(screen.getByText("The scan did not finish (failed).")).toBeInTheDocument();
		expect(createNow()).toBeDisabled();
		expect(createNow()).toHaveAccessibleDescription("Scan acme/shop-api again or remove it.");
		expect(screen.getByText("acme/shop-api did not scan, so the design cannot include it yet.")).toBeInTheDocument();

		startRepoScan.mockResolvedValueOnce({ ok: true, data: { jobId: JOB_AGAIN } });
		await user.click(screen.getByRole("button", { name: "Scan again" }));
		await waitFor(() => expect(createNow()).toBeEnabled());
		expect(startRepoScan).toHaveBeenLastCalledWith({ repoUrl: "https://github.com/acme/shop-api", ref: "main" });
	});

	it("drops a removed row, and with none left asks for a repository", async () => {
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await importShopApi(user);
		await user.click(screen.getByRole("button", { name: "Remove acme/shop-api" }));
		expect(screen.queryByRole("list", { name: "Repositories" })).toBeNull();
		expect(createNow()).toBeDisabled();
		expect(createNow()).toHaveAccessibleDescription("Add a repository, or pick another starting point.");
	});

	it("refuses the same repository twice here, and says a server refusal in place, adding nothing", async () => {
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await importShopApi(user);
		// The list closes to the added row; "Add another repository" opens it again.
		expect(screen.queryByRole("button", { name: "Pick shop-api" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Add another repository" }));
		await user.click(screen.getByRole("button", { name: "Pick shop-api" }));
		expect(screen.getByRole("alert")).toHaveTextContent("Already added. acme/shop-api on main is in this project.");
		expect(startRepoScan).toHaveBeenCalledTimes(1);

		const limit = "The Hobby plan allows 5 repository scans per day.";
		startRepoScan.mockResolvedValueOnce({ ok: false, error: { kind: "entitlement", message: limit, feature: "jobs" } });
		await user.click(screen.getByRole("button", { name: "Pick shop-web" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(limit));
		expect(screen.getAllByRole("listitem").filter((item) => item.hasAttribute("data-list-item"))).toHaveLength(1);
		expect(toastError).not.toHaveBeenCalled();
	});

	it("creates an import with no cloud account, unpriced: the proposal is attached without a placement", async () => {
		tryCreateProject.mockResolvedValue({ ok: true, project: { id: "p1", slug: "shop-api" } });
		attachScanProposal.mockResolvedValue({ ok: true, data: { ok: true, proposal_id: PROPOSAL } });
		const user = userEvent.setup();
		renderScreen({ integrations: INTEGRATIONS.filter((i) => i.slug !== "hetzner") });
		await createButton();
		await importShopApi(user);
		expect(screen.getByText("Priced when the scans finish.")).toBeInTheDocument();
		expect(createNow()).toBeEnabled();
		await user.click(createNow());
		await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
		expect(tryCreateProject.mock.calls[0]?.[0].project.cloud_identity_id).toBeNull();
		expect(attachScanProposal.mock.calls[0]?.[0]).toEqual({ project_id: "p1", scan_job_ids: [JOB] });
	});

	it("compares the clouds at list prices with no cloud account, and says it is an estimate", async () => {
		reads.scans.set(JOB, { status: "SCANNED" });
		reads.proposal = {
			state: "ready",
			proposal_id: PROPOSAL,
			origin: "scan",
			changeset: { proposal_id: PROPOSAL, revision: 1, base_design_revision: null, placement: null, changes: [] },
		};
		reads.comparison = {
			status: "READY",
			comparison: {
				ranked: [
					{ provider: "hetzner", region: "fsn1", monthly: 58, items: [] },
					{ provider: "gcp", region: "europe-west1", monthly: 186, items: [] },
				],
				notEstimated: [{ provider: "alibaba", region: "ap-southeast-1", missing: ["ApsaraDB for Redis · not estimated"] }],
			},
		};
		const user = userEvent.setup();
		renderScreen({ integrations: INTEGRATIONS.filter((i) => i.slug !== "hetzner") });
		await createButton();
		await importShopApi(user);
		const figures = screen.getAllByRole("definition").map((d) => d.textContent);
		expect(figures).toEqual([expect.stringContaining("$58"), expect.stringContaining("$186"), "Not estimated"]);
		expect(screen.getByText(/List-price estimate in each cloud's default region, not a quote/)).toBeInTheDocument();
		expect(createNow()).toBeEnabled();
	});

	it("prices the proposal on the account once every scan has finished, and says the estimate", async () => {
		reads.scans.set(JOB, { status: "SCANNED" });
		reads.proposal = {
			state: "ready",
			proposal_id: PROPOSAL,
			origin: "scan",
			changeset: { proposal_id: PROPOSAL, revision: 1, base_design_revision: null, placement: null, changes: [] },
		};
		reads.prices = new Map<string, AccountPrice>([[HZ, { status: "PRICED", monthly: 64, basis: "fallback", changes: [] }]]);
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await importShopApi(user);
		// Said once, in the estimate: the account rows carry the account's health, not a price.
		expect(screen.getAllByText(/\$64/)).toHaveLength(1);
		expect(screen.getByText(/built-in prices/)).toBeInTheDocument();
		// The footer says nothing about a finished scan: the row and the summary already do.
		expect(screen.queryByText(/Review each proposed component/)).not.toBeInTheDocument();
	});

	it("follows a scan a link hands it, and says when that scan was not found", async () => {
		page.search = `scan=${JOB}`;
		reads.scans.set(JOB, { status: "NOT_FOUND" });
		renderScreen();
		await createButton();
		expect(screen.getByRole("radio", { name: "Repository" })).toBeChecked();
		expect(screen.getByText(/scan was not found/)).toBeInTheDocument();
		expect(createNow()).toBeDisabled();
	});

	it("a failed scan a link hands it is named from its job, offers Scan again, and says why Create is disabled in text", async () => {
		page.search = `scan=${JOB}`;
		reads.scans.set(JOB, {
			status: "FAILED",
			jobStatus: "FAILED",
			repoUrl: "https://github.com/acme/shop-api",
			ref: "main",
		});
		const user = userEvent.setup();
		const { container } = renderScreen();
		await createButton();
		expect(screen.getByText("acme/shop-api")).toBeInTheDocument();
		expect(screen.getByText("acme/shop-api did not scan, so the design cannot include it yet.")).toBeInTheDocument();
		expect(createNow()).toBeDisabled();
		expect(createNow()).toHaveAccessibleDescription("Scan acme/shop-api again or remove it.");
		// The reason is on screen as text, not only in the button's tooltip.
		expect(container.querySelector("[data-slot='create-blocked']")).toHaveTextContent("Scan acme/shop-api again or remove it.");

		startRepoScan.mockResolvedValueOnce({ ok: true, data: { jobId: JOB_AGAIN } });
		await user.click(screen.getByRole("button", { name: "Scan again" }));
		await waitFor(() => expect(createNow()).toBeEnabled());
		expect(startRepoScan).toHaveBeenLastCalledWith({ repoUrl: "https://github.com/acme/shop-api", ref: "main" });
		expect(container.querySelector("[data-slot='create-blocked']")).toBeNull();
		// The row keeps its repository once it follows the new scan.
		expect(screen.getByText("acme/shop-api")).toBeInTheDocument();
	});

	it("a failed scan a link hands it whose repository nothing names offers removing it, not a Scan again it cannot do", async () => {
		page.search = `scan=${JOB}`;
		reads.scans.set(JOB, { status: "FAILED", jobStatus: "FAILED" });
		renderScreen();
		await createButton();
		expect(screen.queryByRole("button", { name: "Scan again" })).toBeNull();
		expect(createNow()).toHaveAccessibleDescription(
			"Remove the scan that did not finish, then add its repository again.",
		);
		expect(screen.getByText("A linked scan did not finish, so the design cannot include it yet.")).toBeInTheDocument();
	});

	it("a scan job that succeeded without a result is a failed scan, said as one, not 'did not finish (success)'", async () => {
		page.search = `scan=${JOB}`;
		reads.scans.set(JOB, { status: "FAILED", jobStatus: "SUCCESS", repoUrl: "https://github.com/acme/shop-api" });
		renderScreen();
		await createButton();
		expect(screen.getByText("The scan ended without a result.")).toBeInTheDocument();
		expect(screen.queryByText(/\(success\)/)).toBeNull();
		expect(screen.getByRole("button", { name: "Scan again" })).toBeInTheDocument();
		expect(createNow()).toBeDisabled();
	});

	it("keeps the repositories across a reload, each with its own scan", async () => {
		const user = userEvent.setup();
		const first = renderScreen();
		await createButton();
		await importShopApi(user);
		startRepoScan.mockResolvedValueOnce({ ok: true, data: { jobId: JOB_WEB } });
		// The list closes to the added row; "Add another repository" opens it again.
		await user.click(screen.getByRole("button", { name: "Add another repository" }));
		await user.click(screen.getByRole("button", { name: "Pick shop-web" }));
		await waitFor(() => expect(screen.getByText("acme/shop-web")).toBeInTheDocument());
		first.unmount();

		renderScreen();
		await createButton();
		expect(screen.getByText(/Restored your draft/)).toBeInTheDocument();
		expect(screen.getByText("acme/shop-api")).toBeInTheDocument();
		expect(screen.getByText("acme/shop-web")).toBeInTheDocument();
		expect(startRepoScan).toHaveBeenCalledTimes(2);
	});
});

describe("CreateProjectScreen — Describe it", () => {
	const DESCRIBED = "00000000-0000-4000-8000-0000000000ee";
	const createNow = () => screen.getByRole("button", { name: "Create project" });
	/** A filled answer: a database the description asked for, in Europe. */
	const FILLED = {
		kind: "filled",
		proposalId: DESCRIBED,
		name: "checkout",
		area: "Europe",
		areaQuote: "EU customers only",
		checked: true,
		changeset: {
			proposal_id: DESCRIBED,
			revision: 1,
			base_design_revision: null,
			placement: null,
			changes: [
				{
					key: "database:checkout-db",
					op: "CREATE",
					component_type: "database",
					payload: { name: "checkout-db", engine: "postgres", engine_version: "16" },
					why: [{ repo_url: "", path: "", signal: "a Postgres database", verified: true }],
					confidence: 0.9,
					cost: null,
					decision: "pending",
				},
			],
		},
	};

	it("blocks Create until it is filled in, then names the project and attaches the proposal", async () => {
		proposeCreate.mockResolvedValue({ ok: true, data: FILLED });
		checkDescribedProposal.mockResolvedValue({ ok: true, data: { ok: true } });
		tryCreateProject.mockResolvedValue({ ok: true, project: { id: "p1", slug: "checkout" } });
		attachDescribedProposal.mockResolvedValue({ ok: true, data: { ok: true, proposal_id: DESCRIBED, placement: "placed" } });
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await user.click(screen.getByRole("radio", { name: "Describe it" }));
		expect(document.querySelector('[data-slot="create-blocked"]')).toHaveTextContent(
			"Fill in from your description, or pick another way to start.",
		);
		expect(createNow()).toBeDisabled();

		await user.type(
			screen.getByRole("textbox", { name: "Describe what this project runs" }),
			"An API with a Postgres database. EU customers only.",
		);
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		await waitFor(() => expect(screen.getByText(/Filled in: the region, name and 1 component/)).toBeInTheDocument());
		expect(proposeCreate).toHaveBeenCalledWith({ prompt: "An API with a Postgres database. EU customers only." });
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveValue("checkout");
		expect(screen.getByText("From your description · EU customers only")).toBeInTheDocument();
		expect(screen.getByText("“a Postgres database”")).toBeInTheDocument();
		expect(createNow()).toBeEnabled();

		await user.click(createNow());
		await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
		const [input] = tryCreateProject.mock.calls[0] ?? [];
		expect(input.cluster.instance_types).toEqual([]);
		expect(attachDescribedProposal).toHaveBeenCalledWith({ project_id: "p1", proposal_id: DESCRIBED });
		expect(attachScanProposal).not.toHaveBeenCalled();
		expect(checkDescribedProposal).toHaveBeenCalledWith({ proposal_id: DESCRIBED });
		expect(push).toHaveBeenCalledWith(`/acme/checkout/architecture?seed=v1.proposal.${DESCRIBED}`);
	});

	it("says a described project needs an account for prices, since it has no scan to compare", async () => {
		proposeCreate.mockResolvedValue({ ok: true, data: FILLED });
		const user = userEvent.setup();
		renderScreen({ integrations: INTEGRATIONS.filter((i) => i.slug !== "hetzner") });
		await createButton();
		await user.click(screen.getByRole("radio", { name: "Describe it" }));
		await user.type(screen.getByRole("textbox", { name: "Describe what this project runs" }), "An API");
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		expect(await screen.findByText(/^Not priced: prices need a cloud account/)).toBeInTheDocument();
		expect(screen.queryByRole("status", { name: "Estimating the cost on each cloud" })).toBeNull();
	});

	it("says in place that a fill left open too long expired, offers Fill in again, and creates nothing", async () => {
		proposeCreate.mockResolvedValue({ ok: true, data: FILLED });
		checkDescribedProposal.mockResolvedValue({ ok: true, data: { ok: false, reason: "expired" } });
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await user.click(screen.getByRole("radio", { name: "Describe it" }));
		await user.type(screen.getByRole("textbox", { name: "Describe what this project runs" }), "An API");
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		await waitFor(() => expect(createNow()).toBeEnabled());
		await user.click(createNow());
		expect(
			await screen.findByText(
				"What you filled in has expired. Fill in again to create the project; your description is still here.",
			),
		).toBeInTheDocument();
		expect(tryCreateProject).not.toHaveBeenCalled();
		expect(attachDescribedProposal).not.toHaveBeenCalled();
		expect(push).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Fill in" })).toBeEnabled();
		expect(screen.getByRole("textbox", { name: "Describe what this project runs" })).toHaveValue("An API");
	});

	it("shows no region hint when the model's words for the place are not the person's own", async () => {
		proposeCreate.mockResolvedValue({ ok: true, data: { ...FILLED, areaQuote: null } });
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await user.click(screen.getByRole("radio", { name: "Describe it" }));
		await user.type(screen.getByRole("textbox", { name: "Describe what this project runs" }), "An API in the EU");
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		await waitFor(() => expect(screen.getByText(/Filled in: the region, name and 1 component/)).toBeInTheDocument());
		expect(screen.queryByText(/From your description ·/)).toBeNull();
	});

	it("Undo puts the form back as it was before Fill in, and keeps the text", async () => {
		proposeCreate.mockResolvedValue({ ok: true, data: FILLED });
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		const before = screen.getByRole<HTMLInputElement>("textbox", { name: "Project name" }).value;
		await user.click(screen.getByRole("radio", { name: "Describe it" }));
		await user.type(screen.getByRole("textbox", { name: "Describe what this project runs" }), "An API");
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument());
		await user.click(screen.getByRole("button", { name: "Undo" }));
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveValue(before);
		expect(screen.getByRole("textbox", { name: "Describe what this project runs" })).toHaveValue("An API");
		expect(createNow()).toBeDisabled();
	});

	it("says the footer's question sentence while the assistant waits for an answer", async () => {
		proposeCreate.mockResolvedValueOnce({
			ok: true,
			data: {
				kind: "question",
				question: {
					text: "One Postgres instance, or Aurora with a reader?",
					choices: [
						{ label: "Postgres 16, one instance", answer: "one instance" },
						{ label: "Aurora Postgres, writer + reader", answer: "aurora" },
					],
				},
			},
		});
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await user.click(screen.getByRole("radio", { name: "Describe it" }));
		await user.type(screen.getByRole("textbox", { name: "Describe what this project runs" }), "An API");
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		await waitFor(() => expect(screen.getByText("One Postgres instance, or Aurora with a reader?")).toBeInTheDocument());
		expect(document.querySelector('[data-slot="create-blocked"]')).toHaveTextContent(
			"Answer the assistant's question to finish filling in.",
		);
	});
});

describe("CreateProjectScreen — creating", () => {
	it("creates a production-only project and lands on the canvas with the template seed", async () => {
		tryCreateProject.mockResolvedValue({ ok: true, project: { id: "p1", slug: "my-first-project" } });
		const user = userEvent.setup();
		renderScreen();
		await user.click(await createButton());
		await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
		const [input] = tryCreateProject.mock.calls[0] ?? [];
		expect(input.project.cloud_identity_id).toBe(HZ);
		expect(input.project.environments.map((env: { name: string }) => env.name)).toEqual(["production"]);
		expect(push).toHaveBeenCalledWith("/acme/my-first-project/architecture?seed=v1.template.standard.hetzner");
	});

	it("sends the draft's attempt id, and remembers the project for Back", async () => {
		tryCreateProject.mockResolvedValue({
			ok: true,
			project: { id: "p1", slug: "my-first-project", project_name: "my-first-project" },
		});
		const user = userEvent.setup();
		renderScreen();
		await user.click(await createButton());
		await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
		const [, opts] = tryCreateProject.mock.calls[0] ?? [];
		expect(opts.idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(JSON.parse(window.sessionStorage.getItem("alethia:created-project:acme") ?? "{}")).toMatchObject({
			slug: "my-first-project",
			name: "my-first-project",
		});
	});

	it("says a create that did not answer may have happened, and Try again sends the same attempt", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			tryCreateProject.mockReturnValueOnce(new Promise(() => undefined));
			tryCreateProject.mockResolvedValueOnce({
				ok: true,
				project: { id: "p1", slug: "my-first-project", project_name: "my-first-project" },
			});
			const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
			renderScreen();
			await user.click(await createButton());
			act(() => {
				vi.advanceTimersByTime(15_000);
			});
			const notice = await screen.findByText(/Create didn't answer, so it isn't known yet whether my-first-project was made\./);
			expect(notice).toHaveTextContent("Trying again is safe: it can't make a second one.");
			expect(push).not.toHaveBeenCalled();

			await user.click(screen.getByRole("button", { name: "Try again" }));
			await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
			const [first, second] = tryCreateProject.mock.calls.map((call) => call[1].idempotencyKey);
			expect(second).toBe(first);
			expect(screen.queryByText(/Create didn't answer/)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("after Back from a new project, says it was made and offers it before a second one", async () => {
		window.sessionStorage.setItem(
			"alethia:created-project:acme",
			JSON.stringify({ slug: "checkout", name: "checkout", at: Date.now() - 60_000 }),
		);
		const user = userEvent.setup();
		renderScreen();
		expect(await screen.findByText(/You created checkout a moment ago\./)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Open checkout" })).toHaveAttribute("href", "/acme/checkout/architecture");
		await user.click(screen.getByRole("button", { name: "Start another project" }));
		expect(screen.queryByText(/You created checkout/)).toBeNull();
		expect(window.sessionStorage.getItem("alethia:created-project:acme")).toBeNull();
	});

	it("does not mention a create older than half an hour", async () => {
		window.sessionStorage.setItem(
			"alethia:created-project:acme",
			JSON.stringify({ slug: "checkout", name: "checkout", at: Date.now() - 31 * 60_000 }),
		);
		renderScreen();
		await createButton();
		expect(screen.queryByText(/You created checkout/)).toBeNull();
	});

	it("cannot be submitted twice while the first create is in flight", async () => {
		tryCreateProject.mockReturnValue(new Promise(() => undefined));
		const user = userEvent.setup();
		renderScreen();
		const create = await createButton();
		await user.click(create);
		await user.click(create);
		expect(tryCreateProject).toHaveBeenCalledTimes(1);
	});

	it("puts a name refusal beside the name, once, and stays on the screen", async () => {
		const taken = 'A project named "my-first-project" already exists in this organization.';
		tryCreateProject.mockResolvedValue({ ok: false, error: taken });
		const user = userEvent.setup();
		renderScreen({ initialSource: "blank", nameTaken: true });
		await user.click(await createButton());
		const field = screen.getByRole("textbox", { name: "Project name" });
		expect(await screen.findByRole("alert")).toHaveTextContent(taken);
		expect(field).toHaveAccessibleDescription(taken);
		expect(toastError).not.toHaveBeenCalled();
		expect(push).not.toHaveBeenCalled();
	});

	it("puts a cloud-account refusal on the cloud account, not on the name", async () => {
		const refusal = "The cloud account on the project cannot be used.";
		tryCreateProject.mockResolvedValue({ ok: false, error: refusal });
		const user = userEvent.setup();
		renderScreen();
		await user.click(await createButton());
		await waitFor(() => expect(screen.getByText(refusal)).toBeInTheDocument());
		expect(screen.getByText(refusal)).toHaveAttribute("id", "cloud_account_error");
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveAttribute("aria-invalid", "false");
	});

	it("shows a refusal about the person above the button, on no field, without re-checking the name", async () => {
		const refusal = "You can't create projects in this organization. Ask an owner or an admin for access.";
		tryCreateProject.mockResolvedValue({ ok: false, code: "forbidden", error: refusal });
		const user = userEvent.setup();
		renderScreen();
		await user.click(await createButton());
		await waitFor(() => expect(screen.getByText(refusal)).toBeInTheDocument());
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveAttribute("aria-invalid", "false");
		expect(screen.getByText(refusal)).not.toHaveAttribute("id", "cloud_account_error");
		expect(toastError).not.toHaveBeenCalled();
		expect(push).not.toHaveBeenCalled();
	});

	it("says a name the org already holds before Create, and will not submit it", async () => {
		reads.availability = { available: false, slug: "my-first-project-2" };
		renderScreen();
		const create = await createButton();
		expect(screen.getByText(/already exists in this organization/)).toBeInTheDocument();
		expect(create).toBeDisabled();
		expect(create).toHaveAccessibleDescription("Choose another project name.");
	});

	it("offers a free name for a taken one, and takes it in one press", async () => {
		reads.availability = { available: false, slug: "my-first-project-2" };
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		await user.click(screen.getByRole("button", { name: "Use my-first-project-2" }));
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveValue("my-first-project-2");
	});

	it("says an empty name in the form's own words, and drops the address until there is one", async () => {
		const user = userEvent.setup();
		renderScreen({ initialSource: "blank" });
		await createButton();
		const field = screen.getByRole("textbox", { name: "Project name" });
		await user.clear(field);
		await user.click(screen.getByRole("button", { name: "Create project" }));
		await waitFor(() => expect(field).toHaveAccessibleDescription("Enter a project name."));
		expect(screen.queryByText(/^acme\//)).toBeNull();
	});

	it("says the address is the Latin spelling of a Cyrillic name, and that a free one is available", async () => {
		reads.availability = { available: true, slug: "plashtaniya" };
		const user = userEvent.setup();
		renderScreen({ initialSource: "blank" });
		await createButton();
		const field = screen.getByRole("textbox", { name: "Project name" });
		await user.clear(field);
		await user.type(field, "Плащания");
		expect(await screen.findByText("The address uses the Latin spelling.")).toBeInTheDocument();
		expect(await screen.findByText(/Available/)).toBeInTheDocument();
	});
});

describe("CreateProjectScreen — a reload", () => {
	it("keeps the starting point, the name and the chosen account", async () => {
		const GCP = "77777777-7777-4777-8777-777777777777";
		const integrations = INTEGRATIONS.map((i) =>
			i.slug === "gcp" ? cloud("gcp", "Google Cloud", [{ identityId: GCP, name: "gcp-main", status: "connected" }]) : i,
		);
		const user = userEvent.setup();
		const first = renderScreen({ integrations });
		await createButton();
		await user.click(screen.getByRole("radio", { name: /AI workloads/ }));
		// The first account (gcp-main) is the default; the person picks the second.
		expect(screen.getByRole("radio", { name: /gcp-main/ })).toBeChecked();
		await user.click(screen.getByRole("radio", { name: /hz-main/ }));
		const field = screen.getByRole("textbox", { name: "Project name" });
		await user.clear(field);
		await user.type(field, "rag-api");
		first.unmount();

		renderScreen({ integrations });
		await createButton();
		expect(screen.getByText(/Restored your draft/)).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveValue("rag-api");
		expect(screen.getByRole("radio", { name: /AI workloads/ })).toBeChecked();
		// The account itself is kept, not re-picked as the first one.
		expect(screen.getByRole("radio", { name: /hz-main/ })).toBeChecked();
	});

	it("keeps the chosen account in the draft", async () => {
		const user = userEvent.setup();
		renderScreen();
		await createButton();
		const field = screen.getByRole("textbox", { name: "Project name" });
		await user.clear(field);
		await user.type(field, "kept");
		await waitFor(() => {
			const drafts = Object.keys(window.sessionStorage).map((k) => window.sessionStorage.getItem(k) ?? "");
			expect(drafts.some((d) => d.includes(`"identityId":"${HZ}"`))).toBe(true);
		});
	});
});
