// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Single source for the cloud-connect setup constants so they aren't hardcoded
// across the per-cloud connect components — and so a self-hosted operator running on
// a different platform account / asset origin can repoint them without code changes.
//
// No hosted default reaches a self-hosted instance (EDN-H7, #6904). The one hosted-only value
// here, the public-read asset bucket, is chosen only when the instance edition contract
// (`types/edition.types.ts`, read by the `[org]` layout and given to the shell) says this is the
// hosted service. Everything else derives from the instance's own origin. Both env reads are at
// RUNTIME (`next-runtime-env`), so a prebuilt self-host image picks up its operator's values
// instead of whatever was baked in at build time.

import { env } from "next-runtime-env";
import { isHostedService, type ShellEdition } from "@/components/shell/shell-edition";
import { useShellEdition } from "@/components/shell/shell-edition-provider";

/**
 * The hosted service's public-read bucket for the connector setup artifacts
 * (`infra/connector-assets`). Used only when the edition contract says the instance IS the hosted
 * service and no origin is configured; never a fallback for a self-managed or unknown edition.
 */
const HOSTED_ASSET_ORIGIN = "https://alethia-connector-assets.s3.eu-west-1.amazonaws.com";

/** A configured origin without surrounding whitespace or trailing slashes; "" when unset. */
function trimOrigin(value: string | undefined): string {
	return (value ?? "").trim().replace(/\/+$/, "");
}

/** This instance's public app origin (`NEXT_PUBLIC_APP_URL`, read at runtime), or "" when unset. */
function appOrigin(): string {
	return trimOrigin(env("NEXT_PUBLIC_APP_URL"));
}

/**
 * Origin that serves the connector setup artifacts (alethia-{aws,gcp,azure,alibaba}-setup.sh,
 * alethia-bootstrap.yaml). In order: `NEXT_PUBLIC_CONNECTOR_ASSETS_ORIGIN` when the operator set
 * it; the hosted bucket when the edition is the hosted service; otherwise this instance's own
 * origin, which serves the same files from the console's `public/`. The `curl` one-liners need an
 * absolute, publicly reachable URL — hence an origin rather than a path.
 */
export function connectorAssetOrigin(edition: ShellEdition | null): string {
	const configured = trimOrigin(env("NEXT_PUBLIC_CONNECTOR_ASSETS_ORIGIN"));
	if (configured) return configured;
	return isHostedService(edition) ? HOSTED_ASSET_ORIGIN : appOrigin();
}

/** Absolute URL for a connector setup asset (e.g. `connectorAssetUrl("alethia-gcp-setup.sh", edition)`). */
export function connectorAssetUrl(file: string, edition: ShellEdition | null): string {
	return `${connectorAssetOrigin(edition)}/${file}`;
}

/**
 * The short host the hosted service serves the setup scripts from: `get.alethialabs.io/<cloud>` is
 * rewritten to this deploy's `public/alethia-<cloud>-setup.sh` (apps/console/next.config.ts), so a
 * command names our own domain and the bytes this release ships. Like HOSTED_ASSET_ORIGIN, it is
 * used only when the edition contract says this instance IS the hosted service
 * (scripts/lib/hosted-default-literals.ts allows it as this one constant's initializer).
 */
const HOSTED_SETUP_HOST = "https://get.alethialabs.io";

/**
 * The issuer the setup scripts default to: the hosted service's, on the apex of the setup host
 * (the `ISSUER_URL` default in each script). Only an
 * issuer that differs from it is named on a command line.
 */
function scriptDefaultIssuer(): string {
	return `https://${new URL(HOSTED_SETUP_HOST).hostname.replace(/^get\./, "")}/api/oidc`;
}

/** A cloud with a keyless setup script. */
export type ConnectorSetupCloud = "aws" | "azure" | "gcp" | "alibaba";

/**
 * Where the one-line command fetches a cloud's setup script from. The hosted service with no
 * operator-configured origin uses the short `get.alethialabs.io/<cloud>`; every other instance uses
 * the file on its own asset origin, exactly as `connectorAssetUrl` resolves it.
 */
export function connectorSetupScriptUrl(cloud: ConnectorSetupCloud, edition: ShellEdition | null): string {
	if (!trimOrigin(env("NEXT_PUBLIC_CONNECTOR_ASSETS_ORIGIN")) && isHostedService(edition)) {
		return `${HOSTED_SETUP_HOST}/${cloud}`;
	}
	return connectorAssetUrl(`alethia-${cloud}-setup.sh`, edition);
}

/**
 * The Alethia OIDC issuer URL the customer's cloud trusts (every managed cloud federates off it).
 * Derived from this instance's public app origin — `${NEXT_PUBLIC_APP_URL}/api/oidc` — so a
 * self-hosted console points its customers at its OWN issuer, and an instance with no origin set
 * yields a relative path rather than the hosted service's issuer. Keep in lockstep with
 * `issuerUrl()` (lib/oidc/issuer.ts, the server-side minter), which has no hosted default either.
 */
export function alethiaIssuerUrl(): string {
	return `${appOrigin()}/api/oidc`;
}

/** What a connect form needs to build its setup commands for this instance. */
export interface ConnectorAssets {
	/** Absolute URL for one setup asset on the origin this instance's edition resolves to. */
	assetUrl: (file: string) => string;
	/** The OIDC issuer URL the customer's cloud is told to trust. */
	issuerUrl: string;
	/** Where the one-line setup command fetches a cloud's script from. */
	setupScriptUrl: (cloud: ConnectorSetupCloud) => string;
}

/**
 * The connector asset URLs and issuer for the instance the shell is rendering, decided from the
 * instance edition the shell was given. Outside the shell the edition is unknown and the hosted
 * bucket is not used.
 */
export function useConnectorAssets(): ConnectorAssets {
	const edition = useShellEdition();
	return {
		assetUrl: (file) => connectorAssetUrl(file, edition),
		issuerUrl: alethiaIssuerUrl(),
		setupScriptUrl: (cloud) => connectorSetupScriptUrl(cloud, edition),
	};
}

/** The OpenTofu/Terraform variable every connector module reads the connector subject from. */
export const CONNECTOR_SUBJECT_VAR = "alethia_connector_subject";

/**
 * What a command shows when this organization's subject has not loaded. The setup scripts and
 * modules refuse it (it is not a subject), so a command copied too early fails before it changes
 * anything rather than writing a trust nobody can use.
 */
const SUBJECT_UNAVAILABLE = "RELOAD_THE_PAGE_TO_LOAD_THIS_ORGANIZATIONS_SUBJECT";

/** The prefix of every connector subject; the setup scripts' `--org` takes what follows it. */
const CONNECTOR_SUBJECT_PREFIX = "alethia:connector:org:";

/**
 * The one-line setup command the connect sheets show:
 *   curl -fsSL <script url> | bash -s -- <args…> --org <organization id> [--issuer <url>]
 * `-f` makes an HTTP error fail instead of piping an error page into bash, and every script runs
 * nothing until its last line, so a download cut short changes nothing. The organization id is what
 * the trust the script writes pins (it is not a secret); before it has loaded the command carries a
 * placeholder the scripts refuse. The issuer is named only when it is not the scripts' default, so a
 * self-hosted console's command points the cloud at its own issuer.
 */
export function connectorSetupCommand(
	scriptUrl: string,
	subject: string | null,
	issuerUrl: string,
	args: readonly string[] = [],
): string {
	const org = subject?.startsWith(CONNECTOR_SUBJECT_PREFIX)
		? subject.slice(CONNECTOR_SUBJECT_PREFIX.length)
		: (subject ?? SUBJECT_UNAVAILABLE);
	const parts = [...args, "--org", org];
	if (issuerUrl !== scriptDefaultIssuer()) parts.push("--issuer", issuerUrl);
	return `curl -fsSL ${scriptUrl} | bash -s -- ${parts.join(" ")}`;
}

/** The `-var "alethia_connector_subject=…"` argument a connector module is applied with. */
export function connectorSubjectVar(subject: string | null): string {
	return `-var "${CONNECTOR_SUBJECT_VAR}=${subject ?? SUBJECT_UNAVAILABLE}"`;
}

/**
 * The variable each cloud's connector module (`apps/console/public/connector-terraform/<cloud>.tf`)
 * reads the issuer from. The modules default it to the hosted issuer, so a command that leaves it out
 * makes a self-hosted console's customer trust the hosted service's issuer instead of this instance's,
 * and the connection then fails to verify. The names differ per module; a test reads them from the
 * module files.
 */
export const CONNECTOR_MODULE_ISSUER_VAR: Record<ConnectorSetupCloud, string> = {
	aws: "issuer_url",
	azure: "issuer_url",
	gcp: "alethia_issuer_url",
	alibaba: "alethia_issuer_url",
};

/**
 * The `tofu init && tofu apply` command a connect sheet shows for a cloud's connector module: the
 * organization's subject, this instance's issuer, then any cloud-specific `-var` arguments. Always
 * `tofu`: the product's engine is OpenTofu, and each sheet says once that Terraform users replace
 * `tofu` with `terraform` (`TofuOrTerraformNote`).
 *   connectorModuleCommand("gcp", subject, issuer, ['-var "project_id=…"'])
 */
export function connectorModuleCommand(
	cloud: ConnectorSetupCloud,
	subject: string | null,
	issuerUrl: string,
	vars: readonly string[] = [],
): string {
	const issuerVar = `-var "${CONNECTOR_MODULE_ISSUER_VAR[cloud]}=${issuerUrl}"`;
	return ["tofu init && tofu apply", connectorSubjectVar(subject), issuerVar, ...vars].join(" ");
}

// Azure needs NO platform app id: the customer's setup script creates a User-Assigned Managed
// Identity in their own subscription and returns its client id, which the connect form collects
// alongside the tenant + subscription ids. Azure federates off the same issuer
// (`alethiaIssuerUrl()`) as the other managed clouds — parity with AWS/GCP/Alibaba, no
// `ALETHIA_AZURE_CLIENT_ID`.

/** Docs base for the connectors guides (per-cloud OpenTofu/CLI walk-throughs). */
export const CONNECTOR_DOCS_BASE = "/docs/guides/connectors";
