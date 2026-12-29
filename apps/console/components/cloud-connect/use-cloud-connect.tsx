"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Cloud connect for a host surface (the Connectors page, the create-project form): one centred
// window for every cloud, opened from the URL.
//
//   ?wizard=cloud-connect&step=<cloud>
//
// The URL is the window's open state, so a refresh, Back or a shared link reopens it on the same
// cloud, and the cloud's form comes back filled in from its draft (identifiers only — see
// `cloud-connect.wizard.ts`). `openConnect` pushes that URL; closing removes it.
//
// TWO WAYS TO HOST IT. A host with no window of its own (the create-project form) renders `dialog`,
// a centred `Dialog` around the flow. A host that already holds one (the Connectors page, whose Add
// connection picker continues into a cloud's steps in the SAME window) renders `content` inside it
// and decides when its window is open from `open`.
//
// WHICH CLOUDS. The forms are a map over every connectable cloud — an exhaustive map the compiler
// keeps complete. Which of them can be OPENED is the server's answer (`offeredClouds` on the
// connectors board, derived from `lib/cloud-providers/availability.ts`). Until that answer arrives
// the build-time list (`AVAILABLE_CLOUDS`) stands in. A link naming a cloud that is not offered opens
// the window on a sentence saying so, never on a form the server would refuse.
//
// KEYLESS READINESS (EDN-H6). AWS, GCP and Azure (and Alibaba when re-enabled) connect keylessly:
// the customer's cloud fetches this instance's issuer keys over HTTPS from the public internet. When
// the server says that cannot work here (`keylessReadiness` on the board — no signing key, or an app
// URL that is not public HTTPS) the window shows "this instance is not publicly reachable" in place
// of the form. A token cloud (Hetzner) is unaffected. Until the server answers, a keyless cloud's
// window waits rather than flashing a form it may take away; if the read fails, the form is shown and
// the connect reports what the cloud says.
//
// WHAT THE HOST GETS BACK. `onConnected` receives a `ConnectedAccount` — the stored identity's id
// and its cloud, nothing else — the moment a connect verifies, so the screen behind can select it.

import { useQuery } from "@tanstack/react-query";
import { AVAILABLE_CLOUDS } from "@repo/cloud-catalog";
import { Button } from "@repo/ui/button";
import { Dialog } from "@repo/ui/dialog";
import { Skeleton } from "@repo/ui/skeleton";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import type {
	CloudAccount,
	CloudAccountSetup,
	ConnectorWithConnection,
} from "@/app/server/actions/connectors";
import { startCloudConnect } from "@/app/server/actions/identities";
import { CLOUD_CONNECT_WIZARD_ID } from "@/components/cloud-connect/cloud-connect.wizard";
import type { ConnectSession } from "@/components/cloud-connect/use-connect-wizard";
import { KeylessNotReachable } from "@/components/cloud-connect/keyless-not-reachable";
import { AwsConnection } from "@/components/connectors/aws-connection";
import { AzureConnection } from "@/components/connectors/azure-connection";
import {
	ConnectDialogBody,
	ConnectDialogContent,
	ConnectDialogFooter,
	ConnectDialogHeader,
	ConnectorMark,
	connectorDocsHref,
} from "@/components/connectors/connect-dialog-parts";
import { AlibabaConnection, TokenCloudConnection } from "@/components/connectors/extra-cloud-connection";
import { GcpConnection } from "@/components/connectors/gcp-connection";
import { HetznerConnection } from "@/components/connectors/hetzner-connection";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import type { ActionResult } from "@/lib/actions/result";
import { type ConnectableCloudSlug, PROVIDERS } from "@/lib/cloud-providers/generated/catalog";
import { isConnectableCloudSlug } from "@/lib/cloud-providers/provider-slug";
import { cloudNeedsPublicIssuer, type KeylessReadiness } from "@/lib/oidc/keyless-readiness";
import { type ConnectedAccount, connectedAccount } from "@/lib/projects/connected-account";
import {
	hrefWithParamPatch,
	isWizardOpenInUrl,
	type ParamPatch,
	readViewParam,
	STEP_PARAM,
	WIZARD_PARAM,
} from "@/lib/query/view-url-params";
import { orpc } from "@/lib/rpc/client";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";

/** What one cloud's window header says. */
interface ConnectCopy {
	readonly title: string;
	readonly description: string;
}

/** Every connectable cloud's window header. Which may be opened is decided by `offeredClouds`, not here. */
const CONNECT_COPY: Record<ConnectableCloudSlug, ConnectCopy> = {
	aws: {
		title: "Connect Amazon Web Services",
		description: "EKS and managed services, through an IAM role you create.",
	},
	gcp: {
		title: "Connect Google Cloud",
		description: "GKE and managed services, through workload identity federation.",
	},
	azure: {
		title: "Connect Microsoft Azure",
		description: "AKS and managed services, through a federated credential.",
	},
	hetzner: {
		title: "Connect Hetzner Cloud",
		description: "Hetzner has no keyless sign-in, so Alethia uses a project API token.",
	},
	alibaba: {
		title: "Connect Alibaba Cloud",
		description: "ACK and managed services, through a RAM role.",
	},
	digitalocean: {
		title: "Connect DigitalOcean",
		description: "Connect with a scoped API token, encrypted at rest.",
	},
	civo: {
		title: "Connect Civo",
		description: "Connect with a scoped API token, encrypted at rest.",
	},
	ovh: {
		title: "Connect OVHcloud",
		description: "Connect with an OVHcloud service account scoped to one Public Cloud project.",
	},
};

/** The clouds a connect may be opened for: the server's answer, or the build-time list until then. */
interface OfferedClouds {
	readonly clouds: readonly string[];
	/** True once the server has answered (or failed to). */
	readonly settled: boolean;
	/** Whether a keyless connect can work here. `undefined` until the server answers, or if it failed. */
	readonly keyless: KeylessReadiness | undefined;
	/** This organization's connector subject, which keyless setup pins. `null` until the server answers. */
	readonly subject: string | null;
}

/** The offered clouds, read from the connectors board while a window is open. */
function useOfferedClouds(enabled: boolean): OfferedClouds {
	const query = useQuery({
		...orpc.connectors.board.queryOptions({ input: {} }),
		staleTime: 5 * 60_000,
		enabled,
	});
	if (query.data !== undefined) {
		return {
			clouds: query.data.offeredClouds,
			settled: true,
			keyless: query.data.keylessReadiness,
			subject: query.data.connectorSubject,
		};
	}
	return { clouds: AVAILABLE_CLOUDS, settled: query.isError, keyless: undefined, subject: null };
}

/** What the window shows for an offered cloud: its form, a wait, or why a keyless connect cannot work. */
type OfferedBody = { kind: "form" } | { kind: "pending" } | { kind: "not-reachable"; readiness: Extract<KeylessReadiness, { ready: false }> };

/** Decides an offered cloud's body from the server's keyless readiness. Token clouds always get the form. */
function offeredBody(cloud: ConnectableCloudSlug, offered: OfferedClouds): OfferedBody {
	if (!cloudNeedsPublicIssuer(cloud)) return { kind: "form" };
	const readiness = offered.keyless;
	if (readiness === undefined) return offered.settled ? { kind: "form" } : { kind: "pending" };
	return readiness.ready ? { kind: "form" } : { kind: "not-reachable", readiness };
}

/** A pending identity a host created ahead, so the first connect saves into it. */
type Seed = { identityId: string } | null | undefined;

interface UseCloudConnectArgs {
	integrations: ConnectorWithConnection[];
	/**
	 * Pending identities the host already created. Optional: without one, the connect session is
	 * started when the person presses Connect (`startCloudConnect`), never just by opening a window.
	 */
	awsSetup?: Seed;
	gcpSetup?: Seed;
	azureSetup?: Seed;
	extraSetup?: Record<string, { identityId: string; externalId?: string }>;
	/**
	 * Re-render the route when the window closes. Right for a host whose server component renders the
	 * connector list (the create-project form); a host that reads the list through a query (the
	 * Connectors page) passes `false` — a connect invalidates that query itself.
	 */
	refreshRouteOnClose?: boolean;
	/** A connect verified: the account, to select it. Called before the person presses Done. */
	onConnected?: (account: ConnectedAccount) => void;
	/**
	 * The host's own params to clear with the window's (the Connectors page's `?add=`), so closing or
	 * finishing a cloud's steps closes the picker they were reached from too.
	 */
	closePatch?: ParamPatch;
	/** Back to the host's picker, drawn in the header; absent for a window opened on its own. */
	onBack?: () => void;
}

/**
 * The cloud connect flow, shared by the Connectors page and the create-project cloud picker. Call
 * {@link CloudConnectResult.openConnect} from a Connect action, then render either
 * {@link CloudConnectResult.dialog} once (a host with no window of its own) or
 * {@link CloudConnectResult.content} inside the host's own window while
 * {@link CloudConnectResult.open} holds. Git, api-key, manage and disconnect are not handled here.
 */
export interface CloudConnectResult {
	/** Opens the connect window for a cloud connector, when the cloud is offered. `patch` rides along. */
	openConnect: (integration: ConnectorWithConnection, patch?: ParamPatch) => Promise<void>;
	/**
	 * Opens the window to re-run ONE existing account's setup: it saves into that account, starts from
	 * the identifiers it was set up with, shows the organization's setup command, and verifies again.
	 */
	openResetup: (integration: ConnectorWithConnection, account: CloudAccount, patch?: ParamPatch) => void;
	/** Whether a cloud's connect window is open in the URL. */
	open: boolean;
	/** The open window's header, body and footer, for a host that renders its own `Dialog`. */
	content: React.ReactNode;
	/** Closes the window (a press of Cancel, Esc or the scrim). */
	close: () => void;
	/** The whole centred window, for a host with no window of its own. */
	dialog: React.ReactNode;
}

/** Runs cloud connect for a host surface. See the header. */
export function useCloudConnect({
	integrations,
	awsSetup,
	gcpSetup,
	azureSetup,
	extraSetup,
	refreshRouteOnClose = true,
	onConnected,
	closePatch,
	onBack,
}: UseCloudConnectArgs): CloudConnectResult {
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const search = searchParams.toString();
	const reader = { get: (name: string) => searchParams.get(name) };
	const open = isWizardOpenInUrl(reader, CLOUD_CONNECT_WIZARD_ID);
	const requested = open ? readViewParam(reader, STEP_PARAM) : null;
	const provider = requested !== null && isConnectableCloudSlug(requested) ? requested : null;
	const offered = useOfferedClouds(open);
	// Seeds already connected: the next connect of that cloud starts a fresh session.
	const [consumed, setConsumed] = useState<readonly ConnectableCloudSlug[]>([]);
	const [verified, setVerified] = useState(false);
	// The account a "Re-run setup" opened the window for, or null for an ordinary connect.
	const [resetup, setResetup] = useState<{
		cloud: ConnectableCloudSlug;
		identityId: string;
		setup: CloudAccountSetup | undefined;
	} | null>(null);

	/** Applies a URL change: `push` for the person's open and close, `replace` after a finish. */
	const navigate = (mode: "push" | "replace", patch: ParamPatch) => {
		const href = hrefWithParamPatch(pathname, search, patch);
		if (mode === "push") router.push(href, { scroll: false });
		else router.replace(href, { scroll: false });
	};

	/** Looks up a connector by slug — used for the window header's mark. */
	const bySlug = (slug: string) => integrations.find((i) => i.slug === slug);

	/** The seeded pending identity for `cloud`, unless it was used or this connect adds another account. */
	const seedFor = (cloud: ConnectableCloudSlug): Seed => {
		// A re-run saves into the account it was opened for, connected cloud or not.
		if (resetup?.cloud === cloud) return { identityId: resetup.identityId };
		if (consumed.includes(cloud) || bySlug(cloud)?.connected) return null;
		if (cloud === "aws") return awsSetup;
		if (cloud === "gcp") return gcpSetup;
		if (cloud === "azure") return azureSetup;
		return extraSetup?.[cloud];
	};

	const openConnect = async (integration: ConnectorWithConnection, patch: ParamPatch = {}): Promise<void> => {
		const slug = integration.slug;
		if (!isConnectableCloudSlug(slug) || !offered.clouds.includes(slug)) return;
		setResetup(null);
		setVerified(false);
		navigate("push", { ...patch, [WIZARD_PARAM]: CLOUD_CONNECT_WIZARD_ID, [STEP_PARAM]: slug });
	};

	/** Opens the window to re-run one account's setup (see `CloudConnectResult.openResetup`). */
	const openResetup = (integration: ConnectorWithConnection, account: CloudAccount, patch: ParamPatch = {}): void => {
		const slug = integration.slug;
		if (!isConnectableCloudSlug(slug)) return;
		setResetup({ cloud: slug, identityId: account.identityId, setup: account.setup });
		setVerified(false);
		navigate("push", { ...patch, [WIZARD_PARAM]: CLOUD_CONNECT_WIZARD_ID, [STEP_PARAM]: slug });
	};

	/**
	 * Leaves the window. After a finish the wizard has already cleared its own params; the host's are
	 * cleared here in the same patch, so the two replaces agree on the address they leave. After a
	 * verify the close is a replace, so Back does not reopen a finished connect.
	 */
	const close = (finished: boolean) => {
		setResetup(null);
		const clear: ParamPatch = { ...closePatch, [WIZARD_PARAM]: null, [STEP_PARAM]: null };
		if (finished) {
			if (closePatch && Object.keys(closePatch).length > 0) navigate("replace", clear);
		} else {
			navigate(verified ? "replace" : "push", clear);
		}
		setVerified(false);
		if (refreshRouteOnClose) router.refresh();
	};

	/** The session one cloud's form saves through. */
	const sessionFor = (cloud: ConnectableCloudSlug, scope: string): ConnectSession => ({
		provider: cloud,
		// A re-run keeps its own draft, so an unfinished ordinary connect cannot overwrite the
		// identifiers it starts from (and the other way round).
		scope: resetup?.cloud === cloud ? `${scope}:resetup:${resetup.identityId}` : scope,
		trustSubject: offered.subject,
		prefill: resetup?.cloud === cloud ? resetup.setup : undefined,
		identity: async (): Promise<ActionResult<{ identityId: string }>> => {
			const seed = seedFor(cloud);
			if (!seed) return startCloudConnect({ provider: cloud });
			const seeded: ActionResult<{ identityId: string }> = { ok: true, data: { identityId: seed.identityId } };
			return seeded;
		},
		onVerified: (identityId) => {
			setConsumed((previous) => (previous.includes(cloud) ? previous : [...previous, cloud]));
			setVerified(true);
			const account = connectedAccount({ identityId, provider: cloud }, offered.clouds);
			if (account.ok) onConnected?.(account.account);
		},
		close,
	});

	// Nothing while closing: the window fades out empty rather than flashing another state.
	const content = !open ? null : provider !== null && offered.clouds.includes(provider) ? (
		<OfferedCloudWindow
			cloud={provider}
			body={offeredBody(provider, offered)}
			integration={bySlug(provider)}
			sessionFor={sessionFor}
			onBack={onBack}
			onUseHetzner={
				offered.clouds.includes("hetzner")
					? () => navigate("replace", { [WIZARD_PARAM]: CLOUD_CONNECT_WIZARD_ID, [STEP_PARAM]: "hetzner" })
					: undefined
			}
			onClose={() => close(false)}
		/>
	) : provider !== null && !offered.settled ? (
		<CloudConnectPending title={CONNECT_COPY[provider].title} />
	) : (
		<CloudNotOffered
			cloud={provider}
			offered={offered.clouds.filter(isConnectableCloudSlug)}
			onBack={onBack}
			onClose={() => close(false)}
		/>
	);

	const dialog = (
		<Dialog open={open} onOpenChange={(next) => (next ? undefined : close(false))}>
			<ConnectDialogContent>{content}</ConnectDialogContent>
		</Dialog>
	);

	return { openConnect, openResetup, open, content, close: () => close(false), dialog };
}

/** The keyless clouds, whose connect window carries no description line or Docs link in its header. */
const KEYLESS_WINDOW: ReadonlySet<string> = new Set(["aws", "gcp", "azure", "alibaba"]);

/** An offered cloud's window: its header over its form, the readiness wait, or the not-reachable state. */
function OfferedCloudWindow({
	cloud,
	body,
	integration,
	sessionFor,
	onBack,
	onUseHetzner,
	onClose,
}: {
	cloud: ConnectableCloudSlug;
	body: OfferedBody;
	integration: ConnectorWithConnection | undefined;
	sessionFor: (cloud: ConnectableCloudSlug, scope: string) => ConnectSession;
	onBack: (() => void) | undefined;
	onUseHetzner: (() => void) | undefined;
	onClose: () => void;
}) {
	if (body.kind === "pending") return <CloudConnectPending title={CONNECT_COPY[cloud].title} />;
	return (
		<>
			<ConnectDialogHeader
				mark={integration ? <ConnectorMark integration={integration} /> : undefined}
				title={CONNECT_COPY[cloud].title}
				// A keyless cloud's window opens on its intro, which says how it connects; a line under
				// the title and a Docs link would say it twice (connectors redesign A). A token cloud
				// keeps the line that says why it is not keyless, and its guide.
				description={KEYLESS_WINDOW.has(cloud) ? undefined : CONNECT_COPY[cloud].description}
				docsHref={integration && !KEYLESS_WINDOW.has(cloud) ? connectorDocsHref(integration) : undefined}
				onBack={onBack}
			/>
			<ConnectDialogBody>
				{body.kind === "not-reachable" ? (
					<KeylessNotReachable
						cloudName={PROVIDERS[cloud].shortName}
						reason={body.readiness.reason}
						onUseHetzner={onUseHetzner}
						onClose={onClose}
					/>
				) : (
					<CloudConnectBody key={cloud} cloud={cloud} sessionFor={sessionFor} />
				)}
			</ConnectDialogBody>
		</>
	);
}

/** One cloud's form, with its draft scoped to the org and the cloud. Mounted only while open. */
function CloudConnectBody({
	cloud,
	sessionFor,
}: {
	cloud: ConnectableCloudSlug;
	sessionFor: (cloud: ConnectableCloudSlug, scope: string) => ConnectSession;
}) {
	const orgSlug = useActiveOrgSlug();
	const session = sessionFor(cloud, `${orgSlug}:${cloud}`);
	switch (cloud) {
		case "aws":
			return <AwsConnection session={session} />;
		case "gcp":
			return <GcpConnection session={session} />;
		case "azure":
			return <AzureConnection session={session} />;
		case "hetzner":
			return <HetznerConnection session={session} />;
		case "alibaba":
			return <AlibabaConnection session={session} />;
		case "digitalocean":
		case "civo":
			return <TokenCloudConnection cloud={cloud} session={session} />;
	}
}

/** The window while the server has not yet said whether a re-enabled cloud is offered. */
function CloudConnectPending({ title }: { title: string }) {
	return (
		<>
			<ConnectDialogHeader title={title} description="Checking what this deployment can connect." />
			<SkeletonRoot className="space-y-4 px-6 py-5">
				<Skeleton className="h-4 w-48" />
				<Skeleton className="h-9 w-full" />
				<Skeleton className="h-9 w-full" />
			</SkeletonRoot>
		</>
	);
}

/** The window opened on a cloud this deployment does not offer, or on no cloud at all. */
function CloudNotOffered({
	cloud,
	offered,
	onBack,
	onClose,
}: {
	cloud: ConnectableCloudSlug | null;
	offered: readonly ConnectableCloudSlug[];
	onBack: (() => void) | undefined;
	onClose: () => void;
}) {
	const sentence =
		cloud === null
			? "This link does not name a cloud that can be connected here."
			: `${PROVIDERS[cloud].name} is not available in this release.`;
	return (
		<>
			<ConnectDialogHeader title="Connect a cloud" description={sentence} onBack={onBack} />
			<ConnectDialogBody>
				<p className="text-ui-md text-text-secondary">
					Connect one of the clouds offered here instead: {offered.map((slug) => PROVIDERS[slug].shortName).join(", ")}.
				</p>
			</ConnectDialogBody>
			<ConnectDialogFooter>
				<Button type="button" variant="outline" onClick={onClose}>
					Close
				</Button>
			</ConnectDialogFooter>
		</>
	);
}
