// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The environment's secret-store picker (#1412).
//
// One environment reads through ONE store — `dominantProvider` picks the first pluggable row's slug
// and applies it to every secret — so the control is per environment and must write its choice to
// EVERY secret row. Leaving rows behind would make the database say two things while the deploy
// silently picks one, which is the ambiguity this control exists to remove.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EnvSettingsCard } from "@/components/design-project/canvas/cards/env-settings-card";
import { CollectionPanel } from "@/components/design-project/canvas/inspector/collection-panel";
import { NODE_REGISTRY } from "@/components/design-project/canvas/graph/node-registry";
import { PROJECT_NODE_ID } from "@/lib/canvas/store/types";
import { board } from "@/lib/canvas/store/board";
import { boardNodes, setBoardNodes } from "@/tests/fixtures/canvas/board";
import type { CanvasNode } from "@/components/design-project/canvas/graph/types";
import type { ConnectorProviderMeta } from "@/lib/connectors/registry.generated";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));

const VAULT: ConnectorProviderMeta = {
	category: "secrets",
	slug: "vault",
	name: "HashiCorp Vault",
	description: "",
	organization: "",
	icon_url: "",
	status: "active",
	listed: true,
	sort_order: 1,
	modulePath: "",
	credentialFields: [],
	providerConfigFields: [
		{ key: "mount_path", label: "Mount path", type: "text", required: true },
	],
};
// Connectable, but no in-cluster read path on the pinned ESO chart — ESO's onepassword provider is
// Connect-server-only, which a bare Service-Account token cannot satisfy, so no chart bump unblocks
// it. (Infisical used to stand here; the ESO 0.9.20 pin ships its provider and made it selectable.)
const ONEPASSWORD: ConnectorProviderMeta = { ...VAULT, slug: "onepassword", name: "1Password" };

const HARBOR: ConnectorProviderMeta = {
	...VAULT,
	category: "registry",
	slug: "harbor",
	name: "Harbor",
	providerConfigFields: [
		{ key: "registry_url", label: "Registry URL", type: "text", required: true },
	],
};

// Category-aware: the sheet renders one picker per category, and a mock that returned the same
// providers for both would let a registry test pass while showing secrets connectors.
vi.mock("@/components/design-project/connectors-context", () => ({
	useConnectedProviders: (category: string) =>
		category === "registry" ? [HARBOR] : [VAULT, ONEPASSWORD],
}));

vi.mock("@/lib/connectors/registry.generated", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/connectors/registry.generated")>();
	return {
		...actual,
		getConnectorProviderBySlug: (slug: string) =>
			[VAULT, ONEPASSWORD].find((p) => p.slug === slug),
	};
});

function seed(secretNames: string[], config: Record<string, unknown> = {}, kind: "secret" | "registry" = "secret") {
	const root = {
		id: PROJECT_NODE_ID,
		type: "project",
		position: { x: 0, y: 0 },
		data: {
			kind: "project",
			config: NODE_REGISTRY.project.defaultData("aws"),
			cloud_identity_id: null,
			provider: "aws",
		},
	} as CanvasNode;
	const secrets = secretNames.map(
		(name) =>
			({
				id: `${kind}-${name}`,
				type: kind,
				position: { x: 0, y: 0 },
				data: {
					kind,
					config: { ...NODE_REGISTRY[kind].defaultData("aws"), name, ...config },
					cloud_identity_id: null,
					provider: "aws",
				},
			}) as CanvasNode,
	);
	setBoardNodes([root, ...secrets]);
	board.document.getState().replaceBaseline([]);
	board.document.setState({ collectionPositions: {} });
	board.view.getState().openCard({ kind: "env-settings" });
	return secrets;
}

/** Each secret node's stored provider, in seed order. */
const providersOf = (kind: "secret" | "registry") =>
	boardNodes()
		.filter((n) => n.data.kind === kind)
		.map((n) => (n.data.config as { provider?: unknown }).provider);
const providers = () => providersOf("secret");

describe("environment secret store", () => {
	beforeEach(() => {
		board.view.getState().openCard(null);
	});

	it("writes the chosen store to EVERY secret in the environment", async () => {
		seed(["api-key", "stripe-key", "sendgrid-key"]);
		const user = userEvent.setup();
		render(<EnvSettingsCard />, { wrapper: queryWrapper() });

		await user.click(screen.getByRole("combobox", { name: /secret/i }));
		await user.click(await screen.findByRole("option", { name: /vault/i }));

		// All three, not just the first — the deploy reads one store for the whole environment.
		expect(providers()).toEqual(["vault", "vault", "vault"]);
	});

	it("reverts every secret to the cluster's native store", async () => {
		seed(["api-key", "stripe-key"], {
			provider: "vault",
			provider_config: { mount_path: "secret" },
		});
		const user = userEvent.setup();
		render(<EnvSettingsCard />, { wrapper: queryWrapper() });

		await user.click(screen.getByRole("combobox", { name: /secret/i }));
		await user.click(await screen.findByRole("option", { name: /cluster native/i }));

		// NULL is the column's sentinel for "no connector" — never a "native" string.
		expect(providers()).toEqual([null, null]);
	});

	// REGRESSION: this behaviour was claimed by #1460 and silently absent — the Add button still
	// called addNode(kind), because the edit that was supposed to add inheritance never applied and
	// nothing asserted it had. A new secret defaulting to native would put the rows back into
	// disagreement, and dominantProvider would fold it into the pluggable store anyway, so the row
	// would describe something the deploy does not do.
	it("a secret added afterwards inherits the environment's store", async () => {
		seed(["api-key"], { provider: "vault", provider_config: { mount_path: "secret" } });
		const user = userEvent.setup();
		render(<CollectionPanel kind="secret" />, { wrapper: queryWrapper() });

		await user.click(screen.getByRole("button", { name: /add/i }));

		// Both the pre-existing secret and the new one.
		expect(providers()).toEqual(["vault", "vault"]);
		const added = boardNodes()
			.filter((n) => n.data.kind === "secret")
			.at(-1);
		expect((added?.data.config as { provider_config?: unknown }).provider_config).toEqual({
			mount_path: "secret",
		});
	});

	it("a secret added to a native environment stays native", async () => {
		seed(["api-key"]);
		const user = userEvent.setup();
		render(<CollectionPanel kind="secret" />, { wrapper: queryWrapper() });

		await user.click(screen.getByRole("button", { name: /add/i }));
		expect(providers().filter(Boolean)).toEqual([]);
	});

	it("offers no store to configure when the environment has no secrets", () => {
		seed([]);
		render(<EnvSettingsCard />, { wrapper: queryWrapper() });
		expect(screen.getByText(/add a secret to choose where/i)).toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: /secret/i })).not.toBeInTheDocument();
	});

	it("won't let a store with no in-cluster read be chosen", async () => {
		seed(["api-key"]);
		const user = userEvent.setup();
		render(<EnvSettingsCard />, { wrapper: queryWrapper() });

		await user.click(screen.getByRole("combobox", { name: /secret/i }));
		const options = await screen.findAllByRole("option");
		const onepassword = options.find((o) => o.textContent?.includes("1Password"));
		// Shown with the reason rather than hidden: selecting it would switch the native store off
		// project-wide and leave nothing to read from.
		expect(onepassword).toHaveAttribute("aria-disabled", "true");
		expect(onepassword?.textContent).toMatch(/no in-cluster read yet/i);
	});
});

describe("environment container registry", () => {
	beforeEach(() => {
		board.view.getState().openCard(null);
	});

	// Registry goes through the SAME dominantProvider collapse as secrets (compose.go:152): the first
	// pluggable row's slug becomes registry_provider for the whole project, and there is exactly ONE
	// pull secret. A row left behind would have its images pulled with a credential for a different
	// registry — an ImagePullBackOff against a secret that exists.
	it("writes the chosen registry to EVERY registry in the environment", async () => {
		seed(["apps", "jobs"], {}, "registry");
		const user = userEvent.setup();
		render(<EnvSettingsCard />, { wrapper: queryWrapper() });

		await user.click(screen.getByRole("combobox", { name: /container registry/i }));
		await user.click(await screen.findByRole("option", { name: /harbor/i }));

		// Both rows, not just the first — one environment pushes through one registry.
		expect(providersOf("registry")).toEqual(["harbor", "harbor"]);
	});

	// `provider_config` on a registry USED to mix PER-ROW cloud settings (immutable tags, scanning)
	// with the per-environment connector knobs, so the picker had to merge its patch over them or it
	// flattened two registries' distinct settings — including when picking the native option they
	// already had. Both became typed columns in #1811 and the picker replaces the bag whole again.
	// The outcome the merge existed to protect is what is asserted, so this keeps catching a
	// regression whichever way the settings are stored.
	it("keeps each registry's own cloud settings across a provider change", async () => {
		seed(["apps", "jobs"], {}, "registry");
		// Give the two rows different native settings.
		const [a, b] = boardNodes()
			.filter((n) => n.data.kind === "registry");
		board.document.getState().updateNodeConfig(a.id, {
			immutable_tags: true,
			vulnerability_scanning: true,
		});
		board.document.getState().updateNodeConfig(b.id, {
			immutable_tags: false,
			vulnerability_scanning: false,
		});

		const user = userEvent.setup();
		render(<EnvSettingsCard />, { wrapper: queryWrapper() });
		await user.click(screen.getByRole("combobox", { name: /container registry/i }));
		await user.click(await screen.findByRole("option", { name: /harbor/i }));

		const configs = boardNodes()
			.filter((n) => n.data.kind === "registry")
			.map(
				(n) =>
					n.data.config as { immutable_tags?: boolean; vulnerability_scanning?: boolean },
			);

		expect(configs[0]).toMatchObject({ immutable_tags: true, vulnerability_scanning: true });
		expect(configs[1]).toMatchObject({ immutable_tags: false, vulnerability_scanning: false });
	});

	it("offers nothing to configure when the environment has no registries", () => {
		seed([], {}, "registry");
		render(<EnvSettingsCard />, { wrapper: queryWrapper() });
		expect(screen.getByText(/add a container registry to choose/i)).toBeInTheDocument();
	});
});
