// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector setup URLs per instance edition (EDN-H7, #6904). The hosted asset bucket is chosen only
// when the edition contract says the instance IS the hosted service; a self-hosted instance (and
// a surface with no edition) is pointed at its own origin, and the issuer never falls back to the
// hosted service.

import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeEnv = new Map<string, string>();
vi.mock("next-runtime-env", () => ({ env: (key: string) => runtimeEnv.get(key) }));

import {
	alethiaIssuerUrl,
	connectorAssetOrigin,
	connectorAssetUrl,
	connectorSetupCommand,
	connectorSetupScriptUrl,
	connectorSubjectVar,
	useConnectorAssets,
} from "@/components/connectors/connector-assets";
import type { ShellEdition } from "@/components/shell/shell-edition";
import { ShellEditionProvider } from "@/components/shell/shell-edition-provider";

const HOSTED: ShellEdition = { deployment: "hosted", edition: "enterprise", offering: "hosted" };
const SELF_HOSTED: ShellEdition = { deployment: "self-managed", edition: "community", offering: "self-hosted" };
const ENTERPRISE: ShellEdition = { deployment: "self-managed", edition: "enterprise", offering: "enterprise" };

const BUCKET = "https://alethia-connector-assets.s3.eu-west-1.amazonaws.com";

beforeEach(() => {
	runtimeEnv.clear();
});

describe("connectorAssetOrigin", () => {
	it("uses the hosted bucket on the hosted service when no origin is configured", () => {
		runtimeEnv.set("NEXT_PUBLIC_APP_URL", "https://console.example.com");
		expect(connectorAssetOrigin(HOSTED)).toBe(BUCKET);
	});

	it.each([
		["self-hosted", SELF_HOSTED],
		["enterprise self-managed", ENTERPRISE],
		["unknown (outside the shell)", null],
	])("points a %s instance at its own origin, never the hosted bucket", (_label, edition) => {
		runtimeEnv.set("NEXT_PUBLIC_APP_URL", "https://alethia.example.com/");
		expect(connectorAssetOrigin(edition)).toBe("https://alethia.example.com");
		expect(connectorAssetUrl("alethia-gcp-setup.sh", edition)).toBe(
			"https://alethia.example.com/alethia-gcp-setup.sh",
		);
	});

	it("never yields the hosted bucket for a self-hosted instance with no origin set", () => {
		expect(connectorAssetOrigin(SELF_HOSTED)).toBe("");
		expect(connectorAssetOrigin(null)).toBe("");
	});

	it("prefers the operator's configured asset origin on every edition", () => {
		runtimeEnv.set("NEXT_PUBLIC_APP_URL", "https://alethia.example.com");
		runtimeEnv.set("NEXT_PUBLIC_CONNECTOR_ASSETS_ORIGIN", " https://assets.example.com// ");
		for (const edition of [HOSTED, SELF_HOSTED, null]) {
			expect(connectorAssetOrigin(edition)).toBe("https://assets.example.com");
		}
	});
});

describe("alethiaIssuerUrl", () => {
	it("is the instance's own origin under /api/oidc", () => {
		runtimeEnv.set("NEXT_PUBLIC_APP_URL", "https://alethia.example.com/");
		expect(alethiaIssuerUrl()).toBe("https://alethia.example.com/api/oidc");
	});

	it("has no hosted default when the origin is unset", () => {
		expect(alethiaIssuerUrl()).toBe("/api/oidc");
		expect(alethiaIssuerUrl()).not.toMatch(/alethialabs/);
	});
});

describe("useConnectorAssets", () => {
	/** Renders the hook under a shell edition provider for `edition`. */
	function renderUnder(edition: ShellEdition) {
		const wrapper = ({ children }: { children: ReactNode }) => (
			<ShellEditionProvider edition={edition}>{children}</ShellEditionProvider>
		);
		return renderHook(() => useConnectorAssets(), { wrapper }).result.current;
	}

	it("reads the edition the shell was given", () => {
		runtimeEnv.set("NEXT_PUBLIC_APP_URL", "https://alethia.example.com");
		expect(renderUnder(HOSTED).assetUrl("alethia-aws-setup.sh")).toBe(`${BUCKET}/alethia-aws-setup.sh`);
		const selfHosted = renderUnder(SELF_HOSTED);
		expect(selfHosted.assetUrl("alethia-aws-setup.sh")).toBe(
			"https://alethia.example.com/alethia-aws-setup.sh",
		);
		expect(selfHosted.issuerUrl).toBe("https://alethia.example.com/api/oidc");
	});

	it("does not use the hosted bucket outside the shell", () => {
		runtimeEnv.set("NEXT_PUBLIC_APP_URL", "https://alethia.example.com");
		const { result } = renderHook(() => useConnectorAssets());
		expect(result.current.assetUrl("alethia-azure-setup.sh")).toBe(
			"https://alethia.example.com/alethia-azure-setup.sh",
		);
	});
});

describe("connector subject in setup commands", () => {
	const SUBJECT = "alethia:connector:org:0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
	const SHAPE = /^alethia:connector:org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

	it("runs a setup script with this organization's id", () => {
		expect(connectorSetupCommand("https://get.alethialabs.io/aws", SUBJECT, "https://alethialabs.io/api/oidc")).toBe(
			"curl -fsSL https://get.alethialabs.io/aws | bash -s -- --org 0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10",
		);
	});

	it("applies a module with this organization's subject", () => {
		expect(connectorSubjectVar(SUBJECT)).toBe(`-var "alethia_connector_subject=${SUBJECT}"`);
	});

	it("never renders a usable subject before the organization's has loaded", () => {
		// The scripts and modules refuse anything not shaped like a subject, so a command copied too
		// early fails before it writes a trust.
		// The scripts build the subject from `--org`, so the placeholder must not complete one either.
		const early = /--org (\S+)/.exec(connectorSetupCommand("https://x/aws", null, "https://alethialabs.io/api/oidc"))?.[1] ?? "";
		expect(`alethia:connector:org:${early}`).not.toMatch(SHAPE);
		const earlyVar = /alethia_connector_subject=([^"]*)/.exec(connectorSubjectVar(null))?.[1] ?? "";
		expect(earlyVar).not.toMatch(SHAPE);
	});
});

describe("the one-line setup command", () => {
	const SUBJECT = "alethia:connector:org:0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";

	it("fetches from get.alethialabs.io on the hosted service", () => {
		expect(connectorSetupScriptUrl("azure", HOSTED)).toBe("https://get.alethialabs.io/azure");
	});

	it("fetches from the instance's own origin everywhere else, and from a configured origin first", () => {
		runtimeEnv.set("NEXT_PUBLIC_APP_URL", "https://alethia.example.com");
		expect(connectorSetupScriptUrl("gcp", SELF_HOSTED)).toBe("https://alethia.example.com/alethia-gcp-setup.sh");
		expect(connectorSetupScriptUrl("gcp", null)).toBe("https://alethia.example.com/alethia-gcp-setup.sh");
		runtimeEnv.set("NEXT_PUBLIC_CONNECTOR_ASSETS_ORIGIN", "https://assets.example.com");
		expect(connectorSetupScriptUrl("aws", HOSTED)).toBe("https://assets.example.com/alethia-aws-setup.sh");
	});

	it("puts positional arguments first and names a non-default issuer", () => {
		expect(
			connectorSetupCommand("https://alethia.example.com/alethia-azure-setup.sh", SUBJECT, "https://alethia.example.com/api/oidc", [
				"SUB",
				"--rg",
				"team-payments",
			]),
		).toBe(
			"curl -fsSL https://alethia.example.com/alethia-azure-setup.sh | bash -s -- SUB --rg team-payments --org 0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10 --issuer https://alethia.example.com/api/oidc",
		);
	});

	it("fails on an HTTP error instead of piping an error page into bash", () => {
		expect(connectorSetupCommand("https://get.alethialabs.io/gcp", SUBJECT, "https://alethialabs.io/api/oidc")).toMatch(
			/^curl -fsSL /,
		);
	});
});
