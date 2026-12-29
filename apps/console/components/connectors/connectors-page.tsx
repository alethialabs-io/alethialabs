"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Connectors page (`/{org}/~/connectors`) — redesign 2026-12-26, direction A "Your connections".
//
// WHAT IS ON IT. One table of what this organization has connected, one row per connection, under
// Clouds, Source, Agents (the viewer's own) and Optional; one Add connection button; one centred
// window that is, in turn, the catalogue picker, a provider's connect steps, or a connection's manage
// view; and the disconnect confirmation above it. No card grid, no view toggle, no right-hand sheets.
//
// WHAT IT RENDERS FROM. Two reads: `connectors.board` (the catalogue, `canManage`, what this
// deployment offers) and `connectors.connections` (the list for the filter, keyset-paged, with the
// Kind and State facets over the unfiltered rows). The page keeps no list of clouds and no permission
// rule of its own.
//
// THE URL IS THE STATE (connectors-url.ts): the filters, which window is open and on what, and the
// disconnect confirmation. A refresh, Back or a pasted link reproduces the screen.

import { useQuery } from "@tanstack/react-query";
import { Button } from "@repo/ui/button";
import { Dialog } from "@repo/ui/dialog";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { RegionError } from "@repo/ui/region-error";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { Circle, CircleAlert, Layers, Plus } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { disconnectAgent } from "@/app/server/actions/agents/connections";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { type ConnectorWithConnection, deleteConnectorCredential } from "@/app/server/actions/connectors";
import { deleteProviderToken, disconnectCloudAccount, verifyCloudAccount } from "@/app/server/actions/identities";
import { useCloudConnect } from "@/components/cloud-connect/use-cloud-connect";
import { CLOUD_CONNECT_WIZARD_ID } from "@/components/cloud-connect/cloud-connect.wizard";
import { ConnectDialogContent } from "@/components/connectors/connect-dialog-parts";
import { AgentConnectView, ApiKeyConnectView, GitConnectView } from "@/components/connectors/connect-flows";
import { kindLabel, healthLabel } from "@/components/connectors/connections-copy";
import { ConnectionsTable, type RowActions } from "@/components/connectors/connections-table";
import {
	CONNECTION_SEARCH_MAX,
	DEFAULT_CONNECTION_FILTERS,
	type ConnectionRow,
	agentGrantOf,
	normalizeConnectionQuery,
} from "@/components/connectors/connections";
import { boardRefusalOf, connectorKeys } from "@/components/connectors/connectors-board";
import { ConnectorsDisconnectDialog, type DisconnectTarget } from "@/components/connectors/connectors-disconnect-dialog";
import {
	LINK_ERROR_PARAM,
	linkCallbackFailureMessage,
} from "@/components/connectors/connectors-link-error";
import { acceptsNewConnections, githubAppInstallHref, listedConnectors } from "@/components/connectors/connectors-query";
import { ConnectorsSkeleton } from "@/components/connectors/connectors-skeleton";
import {
	ACCOUNT_PARAM,
	ADD_PARAM,
	CLOSE_ALL,
	CONNECT_PARAM,
	CONNECTOR_PARAM,
	DISCONNECT_PARAM,
	RETIRED_PARAMS,
	paramForDisconnect,
	retiredParamsPatch,
	parseDisconnect,
} from "@/components/connectors/connectors-url";
import { ConnectorManageView } from "@/components/connectors/connector-manage";
import { ConnectorPicker, type PickerEntry, pickerEntries } from "@/components/connectors/connector-picker";
import { GITHUB_APP_PARAM, type GitHubAppReturn, githubAppNotice, parseGitHubAppReturn } from "@/components/connectors/github-app-notice";
import { RequestCloudView, requestableCloudFor } from "@/components/connectors/request-cloud";
import { StartHere } from "@/components/connectors/start-here";
import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { ListFooter } from "@/components/list/list-footer";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { AGENT_APPS } from "@/lib/agents/catalog";
import { captureException } from "@/lib/analytics/track";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { connectRoute } from "@/lib/connectors/helpers";
import { asGitProvider } from "@/lib/connectors/git-providers";
import { type ParamPatch, STEP_PARAM, WIZARD_PARAM, hrefWithParamPatch } from "@/lib/query/view-url-params";
import { useConnectionsList, useConnectorsBoard } from "@/lib/query/use-connectors-query";
import { orpc } from "@/lib/rpc/client";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useConnectorFilters } from "@/lib/stores/use-connector-filters";
import { useIsHosted, useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { REQUESTABLE_CLOUD_NAMES, type RequestableCloud } from "@/lib/validations/feedback";

/** The `?connect=` value of the request view. */
const REQUEST_CONNECT = "request";

/** The `?connect=` value of an agent app's connect view. */
function agentConnectValue(slug: string): string {
	return `agent:${slug}`;
}

/**
 * Removes what `target` names, through the one action that owns it: a git link
 * (`deleteProviderToken`), an api_key credential (`deleteConnectorCredential`), or a cloud account
 * (`disconnectCloudAccount`). A connector none of them owns is refused here rather than reported done.
 */
function disconnectConnector(target: DisconnectTarget): Promise<ActionResult<unknown>> {
	const { integration, identityId } = target;
	if (integration.category === "git") return deleteProviderToken({ provider: asGitProvider(integration.slug) });
	if (integration.category === "cloud") {
		const cloudId = identityId ?? integration.connection_details?.cloud_identity_id;
		if (!cloudId) {
			return Promise.resolve({
				ok: false,
				error: { kind: "not-found", message: `${integration.name} has no account to disconnect.` },
			});
		}
		return disconnectCloudAccount({ identityId: cloudId });
	}
	if (integration.auth_method === "api_key") return deleteConnectorCredential({ slug: integration.slug });
	return Promise.resolve({
		ok: false,
		error: { kind: "conflict", message: `${integration.name} cannot be disconnected from here. Contact support.` },
	});
}

/**
 * What a `?connect=` value may open, once the board can say: its view stays in the URL; a cloud becomes
 * the cloud wizard's params; GitHub with its App in any state but "not installed" opens its manage view;
 * anything else is refused with a sentence.
 */
type ConnectResolution =
	| { kind: "view" }
	| { kind: "cloud"; slug: string }
	| { kind: "manage"; slug: string }
	| { kind: "refused"; message: string };

/** The connections page. See the header. */
export function ConnectorsPage({ orgSlug }: { orgSlug: string }) {
	const t = useTranslations("connectors");
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const search = searchParams.toString();
	const hydrated = useHydrated();
	const isHosted = useIsHosted();
	const orgName = useWorkspaceStore((s) => s.organizations.find((o) => o.id === s.activeOrgId)?.name ?? orgSlug);

	/** Applies a URL change: `push` for what the person opens and closes, `replace` for corrections. */
	const navigate = (mode: "push" | "replace", patch: ParamPatch) => {
		const href = hrefWithParamPatch(pathname, search, patch);
		if (mode === "push") router.push(href, { scroll: false });
		else router.replace(href, { scroll: false });
	};

	// ── The console filter standard (lib/query/README.md → "Server-side filters") ───────────────
	// store → URL sync → debounce → normalize → the read's input (its key).
	const filters = useConnectorFilters((s) => s.filters);
	const setFilter = useConnectorFilters((s) => s.set);
	const patchFilters = useConnectorFilters((s) => s.patch);
	const resetFilters = useConnectorFilters((s) => s.reset);
	const { inputRef, shortcut } = useListSearchShortcut();
	const urlRead = useFilterUrlSync(useConnectorFilters, DEFAULT_CONNECTION_FILTERS, undefined, {
		retiredParams: RETIRED_PARAMS,
	});
	const debouncedSearch = useDebouncedValue(filters.search, 250, { urlRead });
	const query = useMemo(
		() => normalizeConnectionQuery({ ...filters, search: debouncedSearch }),
		[filters, debouncedSearch],
	);

	// An older link's filters (`?type=cloud` from the overview, `?groups=`, `?health=`) land as the new
	// ones. Declared after the URL sync, so the store already holds the link's own filters; the sync
	// removes the retired params on its next write.
	const legacyHandled = useRef(false);
	useEffect(() => {
		if (legacyHandled.current) return;
		legacyHandled.current = true;
		const patch = retiredParamsPatch(searchParams);
		if (patch) patchFilters(patch);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only: the link the page arrived on
	}, []);

	const board = useConnectorsBoard();
	const list = useConnectionsList(query);
	const canManage = board.data?.canManage ?? false;
	const offeredClouds = useMemo(() => board.data?.offeredClouds ?? [], [board.data]);
	const platformConfigured = useMemo(() => board.data?.platformConfigured ?? {}, [board.data]);
	const integrations = useMemo(
		() => listedConnectors(board.data?.integrations ?? [], offeredClouds),
		[board.data, offeredClouds],
	);
	const entries = useMemo(
		() => pickerEntries(integrations, offeredClouds, platformConfigured),
		[integrations, offeredClouds, platformConfigured],
	);
	/** A connector by slug. */
	const bySlug = (slug: string | null) => (slug ? integrations.find((i) => i.slug === slug) : undefined);

	// ── The overlays, from the URL ─────────────────────────────────────────────────────────────
	const addOpen = searchParams.get(ADD_PARAM) === "1";
	const connectParam = searchParams.get(CONNECT_PARAM);
	const connectorParam = searchParams.get(CONNECTOR_PARAM);
	const accountParam = searchParams.get(ACCOUNT_PARAM);
	const disconnectRef = parseDisconnect(searchParams.get(DISCONNECT_PARAM));
	// A git link that failed at the provider returns with `?link_error=<provider>&error=<code>`; the
	// provider's connect view reopens saying why. Read once, from the URL the page arrived on.
	const [linkFailure] = useState<{ slug: string; message: string } | null>(() => {
		const message = linkCallbackFailureMessage(new URLSearchParams(search));
		const provider = searchParams.get(LINK_ERROR_PARAM);
		return message !== null && provider !== null && /^[a-z]+$/.test(provider) ? { slug: provider, message } : null;
	});
	const [requestInitial, setRequestInitial] = useState<RequestableCloud | null>(null);

	/** Back to the picker, for a window reached from it. */
	const backToPicker = addOpen ? () => navigate("push", { [CONNECT_PARAM]: null }) : undefined;

	const cloudConnect = useCloudConnect({
		integrations,
		refreshRouteOnClose: false,
		closePatch: { [ADD_PARAM]: null },
		onBack: addOpen ? () => navigate("push", { [WIZARD_PARAM]: null, [STEP_PARAM]: null }) : undefined,
	});

	/** Closes the window, whatever it shows. */
	const closeWindow = () => {
		if (cloudConnect.open) cloudConnect.close();
		else navigate("push", CLOSE_ALL);
	};

	// ── Writes (ADR 0005 D4): each invalidates every key that shows what it changed ─────────────
	const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
	const reverify = useActionMutation(verifyCloudAccount, {
		invalidates: connectorKeys(),
		// A verified account's row is the answer: its Verifying clears and its State cell stays empty.
		outcome: { on: "screen" },
		onSuccess: (result) => {
			// A failed verification is a problem, not a success to announce: it is said here, and the
			// reason is the account's own `lastError`, shown in its manage view.
			if (!result.verified) toast.error(t("page.verifyFailed"));
		},
	});
	/** Re-verifies one cloud account; its row reads Verifying until the answer lands. */
	const reverifyAccount = async (identityId: string): Promise<void> => {
		const id = `cloud:${identityId}`;
		setPendingIds((prev) => new Set(prev).add(id));
		try {
			await reverify.mutateAsync({ identityId }).catch(() => undefined);
		} finally {
			setPendingIds((prev) => {
				const next = new Set(prev);
				next.delete(id);
				return next;
			});
		}
	};
	const disconnect = useActionMutation(disconnectConnector, {
		// A disconnected cloud account also leaves its projects without one, so they are re-read.
		invalidates: [...connectorKeys(), orpc.workspace.projects.key()],
		// The dialog closes onto a table without the row.
		outcome: { on: "screen" },
	});
	const agentGrantId = connectorParam ? agentGrantOf(connectorParam) : null;
	const agentDisconnectId = disconnectRef ? agentGrantOf(disconnectRef.manageKey) : null;
	const agents = useQuery(
		orpc.agents.connected.queryOptions({ input: undefined, enabled: agentGrantId !== null || agentDisconnectId !== null }),
	);
	// An agent's projects, and each cloud account's "Used by" in its manage window.
	const projects = useQuery(orpc.workspace.projects.queryOptions({ enabled: connectorParam !== null }));
	const agentDisconnecting = agents.data?.connected.find((g) => g.grantId === agentDisconnectId) ?? null;
	const disconnectAgentMutation = useActionMutation(disconnectAgent, {
		invalidates: [orpc.agents.connected.key(), orpc.connectors.key()],
		// The dialog closes onto a table without the agent's row.
		outcome: { on: "screen" },
		onSuccess: () => navigate("replace", { [DISCONNECT_PARAM]: null, [CONNECTOR_PARAM]: null }),
	});

	/** Starts connecting a catalogue connector, from the picker, Start here or a manage view. */
	const startConnect = (integration: ConnectorWithConnection) => {
		if (!canManage || !acceptsNewConnections(integration, offeredClouds)) return;
		const route = connectRoute(integration);
		if (route === "cloud") {
			void cloudConnect.openConnect(integration, { [CONNECTOR_PARAM]: null, [ACCOUNT_PARAM]: null });
			return;
		}
		// GitHub with its App installed, waiting, or not set up on this instance: its manage view holds the action.
		const app = integration.github_app;
		if (app && app.kind !== "not_installed") {
			navigate("push", { [ADD_PARAM]: null, [CONNECTOR_PARAM]: integration.slug });
			return;
		}
		if (integration.connected && route === "api_key") {
			navigate("push", { [ADD_PARAM]: null, [CONNECTOR_PARAM]: integration.slug });
			return;
		}
		navigate("push", { [CONNECTOR_PARAM]: null, [ACCOUNT_PARAM]: null, [CONNECT_PARAM]: integration.slug });
	};

	/** What a picked entry opens. */
	const pick = (entry: PickerEntry) => {
		if (entry.type === "agent") navigate("push", { [CONNECT_PARAM]: agentConnectValue(entry.app.slug) });
		else startConnect(entry.integration);
	};

	/** Opens the request view, preselecting the cloud a search named. */
	const openRequest = (cloud: RequestableCloud | null) => {
		setRequestInitial(cloud);
		navigate("push", { [ADD_PARAM]: "1", [CONNECT_PARAM]: REQUEST_CONNECT });
	};

	/** Resolves a `?connect=` value against the board. */
	const resolveConnect = (value: string): ConnectResolution => {
		if (value === REQUEST_CONNECT) {
			return isHosted ? { kind: "view" } : { kind: "refused", message: t("link.unknown") };
		}
		if (value.startsWith("agent:")) {
			return AGENT_APPS.some((app) => agentConnectValue(app.slug) === value)
				? { kind: "view" }
				: { kind: "refused", message: t("link.unknown") };
		}
		const integration = bySlug(value);
		if (!integration) return { kind: "refused", message: t("link.unknown") };
		// GitHub: the CLI's and the agents' refusal links here (GIT-G3); its manage view reads the App's
		// state and offers its one action, and needs no permission to read.
		const app = integration.github_app;
		if (app && app.kind !== "not_installed") return { kind: "manage", slug: integration.slug };
		if (!acceptsNewConnections(integration, offeredClouds)) {
			return { kind: "refused", message: t("link.notOffered", { name: integration.name }) };
		}
		if (integration.status !== "active" && !integration.connected) {
			return { kind: "refused", message: t("link.comingSoon", { name: integration.name }) };
		}
		if (
			(integration.category === "cloud" || integration.category === "git") &&
			platformConfigured[integration.slug] === false &&
			!integration.connected
		) {
			return { kind: "refused", message: t("link.unavailable", { name: integration.name }) };
		}
		if (!canManage) return { kind: "refused", message: MANAGE_DENIED_REASON };
		if (integration.category === "cloud") return { kind: "cloud", slug: integration.slug };
		return { kind: "view" };
	};

	// `?connect=<slug>` from a link (elench, the setup guide, the CLI): once the board can say what it
	// is, a cloud becomes the cloud wizard's params, GitHub's App state its manage view, and a link
	// that cannot open says why and goes. A view the picker opened resolves to itself.
	const connectResolved = useRef<string | null>(null);
	useEffect(() => {
		if (!board.data || !connectParam || connectResolved.current === connectParam) return;
		connectResolved.current = connectParam;
		const resolved = resolveConnect(connectParam);
		if (resolved.kind === "cloud") {
			navigate("replace", { [CONNECT_PARAM]: null, [WIZARD_PARAM]: CLOUD_CONNECT_WIZARD_ID, [STEP_PARAM]: resolved.slug });
		} else if (resolved.kind === "manage") {
			navigate("replace", { [CONNECT_PARAM]: null, [ADD_PARAM]: null, [CONNECTOR_PARAM]: resolved.slug });
		} else if (resolved.kind === "refused") {
			toast.info(resolved.message);
			navigate("replace", { [CONNECT_PARAM]: null });
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the param and the board's arrival
	}, [board.data, connectParam]);

	// A git link that failed at the provider or in the OAuth callback returns with
	// `?link_error=<provider>&error=<code>`. The provider's connect view reopens saying why, and the
	// params go so a refresh does not say it twice.
	const linkErrorHandled = useRef(false);
	useEffect(() => {
		if (linkErrorHandled.current) return;
		linkErrorHandled.current = true;
		const message = linkCallbackFailureMessage(new URLSearchParams(search));
		if (message === null) return;
		const provider = searchParams.get(LINK_ERROR_PARAM);
		captureException(new Error(`git link callback failed: ${searchParams.get("error") ?? "no code"}`), {
			area: "connectors",
			provider: provider ?? "unknown",
		});
		const reopen = linkFailure !== null;
		if (!reopen) toast.error(message);
		navigate("replace", {
			[LINK_ERROR_PARAM]: null,
			error: null,
			error_description: null,
			[CONNECT_PARAM]: reopen ? linkFailure.slug : null,
		});
		// eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only: the URL the callback returned to
	}, []);

	// The GitHub App install's return (`?github_app=<outcome>`, GIT-G3): once the board has loaded, say
	// how it ended, open GitHub's manage view when there is something new in it, and remove the param.
	const githubHandled = useRef(false);
	useEffect(() => {
		const raw = searchParams.get(GITHUB_APP_PARAM);
		if (githubHandled.current || raw === null || !board.data) return;
		githubHandled.current = true;
		const outcome: GitHubAppReturn | null = parseGitHubAppReturn(raw);
		const github = bySlug("github");
		const open = github && (outcome === "bound" || outcome === "pending_owner");
		navigate("replace", { [GITHUB_APP_PARAM]: null, ...(open ? { [CONNECTOR_PARAM]: "github" } : {}) });
		if (!outcome) return;
		const app = github?.github_app;
		const accountLogin =
			app?.kind === "installed"
				? (app.installations[0]?.accountLogin ?? null)
				: app?.kind === "pending_owner"
					? app.request.accountLogin
					: null;
		const notice = githubAppNotice(outcome, { accountLogin, orgName: orgSlug });
		const retry = notice.retry
			? { label: t("page.retry"), onClick: () => window.location.assign(githubAppInstallHref(`/${orgSlug}/~/connectors`)) }
			: undefined;
		if (notice.tone === "success") toast.success(notice.sentence);
		else if (notice.tone === "info") toast.info(notice.sentence);
		else toast.error(notice.sentence, retry ? { action: retry } : undefined);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the board arrives
	}, [board.data]);

	/** What one row's menu offers this viewer. */
	const rowActions = (row: ConnectionRow): RowActions => {
		const integration = bySlug(row.slug);
		const actions: RowActions = {
			onManage: (r) => navigate("push", { [CONNECTOR_PARAM]: r.manageKey, [ACCOUNT_PARAM]: r.accountId }),
		};
		if (row.kind === "agents") {
			actions.onDisconnect = (r) => navigate("push", { [DISCONNECT_PARAM]: r.manageKey });
			return actions;
		}
		if (!canManage || !integration) return actions;
		if (row.kind === "clouds" && row.accountId) {
			const id = row.accountId;
			actions.onReverify = () => void reverifyAccount(id);
		}
		if (row.state === "expired" && row.id.startsWith("git:")) actions.onReconnect = () => startConnect(integration);
		if (row.state === "not_installed") {
			actions.onReconnect = () => window.location.assign(githubAppInstallHref(`/${orgSlug}/~/connectors`));
		}
		// A GitHub installation is removed on GitHub, and a bot credential in its manage view's own
		// section (it is not the personal link `disconnectConnector` removes); every other row here.
		if (!row.id.startsWith("github:") && !row.id.startsWith("gitbot:")) {
			actions.onDisconnect = (r) => navigate("push", { [DISCONNECT_PARAM]: paramForDisconnect(r.manageKey, r.accountId) });
		}
		return actions;
	};

	// ── The window's content ────────────────────────────────────────────────────────────────────
	let windowContent: React.ReactNode = null;
	let wide = false;
	if (cloudConnect.open) {
		windowContent = cloudConnect.content;
	} else if (connectParam) {
		if (connectParam === REQUEST_CONNECT) {
			windowContent = <RequestCloudView initial={requestInitial} onBack={backToPicker} onClose={closeWindow} />;
		} else if (connectParam.startsWith("agent:")) {
			const app = AGENT_APPS.find((a) => agentConnectValue(a.slug) === connectParam);
			if (app) windowContent = <AgentConnectView app={app} onBack={backToPicker} onClose={closeWindow} />;
		} else {
			const integration = bySlug(connectParam);
			if (integration && connectRoute(integration) === "git") {
				windowContent = (
					<GitConnectView
						key={integration.slug}
						integration={integration}
						orgSlug={orgSlug}
						failure={linkFailure?.slug === integration.slug ? linkFailure.message : null}
						onBack={backToPicker}
						onClose={closeWindow}
					/>
				);
			} else if (integration && connectRoute(integration) === "api_key") {
				windowContent = <ApiKeyConnectView integration={integration} onBack={backToPicker} onDone={closeWindow} />;
			}
		}
	} else if (connectorParam) {
		windowContent = (
			<ConnectorManageView
				manageKey={connectorParam}
				integration={bySlug(connectorParam)}
				accountId={accountParam}
				canManage={canManage}
				offeredClouds={offeredClouds}
				agents={agents.data}
				agentsPending={agents.isPending}
				projects={projects.data}
				orgName={orgName}
				orgSlug={orgSlug}
				actions={{
					onConnect: () => {
						const integration = bySlug(connectorParam);
						if (integration) startConnect(integration);
					},
					onInstallGitHub: () => window.location.assign(githubAppInstallHref(`/${orgSlug}/~/connectors`)),
					onDisconnect: (accountId) => navigate("push", { [DISCONNECT_PARAM]: paramForDisconnect(connectorParam, accountId) }),
					onReverify: reverifyAccount,
					onResetup: (account) => {
						const integration = bySlug(connectorParam);
						if (integration && canManage && acceptsNewConnections(integration, offeredClouds)) {
							cloudConnect.openResetup(integration, account, { [CONNECTOR_PARAM]: null, [ACCOUNT_PARAM]: null });
						}
					},
					onClose: closeWindow,
				}}
			/>
		);
	} else if (addOpen) {
		wide = true;
		windowContent = (
			<ConnectorPicker
				entries={entries}
				rows={list.rows}
				orgName={orgName}
				onPick={pick}
				onRequestCloud={isHosted ? () => openRequest(null) : undefined}
				deniedReason={canManage ? null : MANAGE_DENIED_REASON}
			/>
		);
	}
	const windowOpen = windowContent !== null;

	// The disconnect confirmation's target, from `?disconnect=`.
	const disconnectIntegration = disconnectRef && !agentDisconnectId ? bySlug(disconnectRef.manageKey) : undefined;
	const disconnectTarget: DisconnectTarget | null = disconnectIntegration
		? { integration: disconnectIntegration, identityId: disconnectRef?.accountId ?? undefined }
		: null;

	// ── The renders a read can have: pending, refused, failed, data ─────────────────────────────
	if (board.isPending || list.isPending) return <ConnectorsSkeleton />;
	const refusal = board.isError ? boardRefusalOf(board.error) : list.query.isError ? boardRefusalOf(list.query.error) : null;
	if ((board.isError && board.data === undefined) || (list.query.isError && list.query.data === undefined)) {
		return refusal ? (
			<RegionRefusal refusal={refusal} subject={t("page.noun")} />
		) : (
			<RegionError
				title={t("page.failedTitle")}
				description={t("page.failedDescription")}
				onRetry={() => {
					void board.refetch();
					void list.query.refetch();
				}}
			/>
		);
	}
	const stale = board.isError || list.query.isError;
	const filtered = Object.keys(query).length > 0;
	const requestable = isHosted ? requestableCloudFor(filters.search) : null;

	return (
		<>
			<div className="space-y-4">
				{!canManage ? (
					<p role="note" data-slot="connectors-read-only" className="text-ui-sm text-text-secondary">
						{t("page.readOnly")} {MANAGE_DENIED_REASON}
					</p>
				) : null}

				{list.universeEmpty === true ? (
					<StartHere
						entries={entries}
						canManage={canManage}
						onPick={pick}
						onOther={() => navigate("push", { [ADD_PARAM]: "1" })}
					/>
				) : (
					<>
						{/* Disabled until hydrated: a keystroke before that lands in server HTML that
						    hydration then resets. */}
						<fieldset disabled={!hydrated} className="m-0 min-w-0 border-0 p-0">
							<ListToolbar
								search={{
									value: filters.search,
									onChange: (value) => setFilter("search", value),
									placeholder: t("page.searchPlaceholder"),
									ariaLabel: t("page.searchLabel"),
									inputRef,
									shortcut,
								}}
								facets={[
									{
										label: t("facets.kind"),
										icon: Layers,
										options: (list.facets?.kind ?? []).map((o) => ({
											value: o.value,
											label: kindLabel(t, o.value),
											count: o.count,
										})),
										value: filters.kind,
										onChange: (next) => setFilter("kind", next),
									},
									{
										label: t("facets.state"),
										icon: Circle,
										options: (list.facets?.state ?? []).map((o) => ({
											value: o.value,
											label: healthLabel(t, o.value),
											count: o.count,
										})),
										value: filters.state,
										onChange: (next) => setFilter("state", next),
									},
								]}
								reset={{ count: countActiveFilters(filters, DEFAULT_CONNECTION_FILTERS), onReset: resetFilters }}
								actions={
									<Button onClick={() => navigate("push", { [ADD_PARAM]: "1" })}>
										<Plus aria-hidden />
										{t("page.add")}
									</Button>
								}
							/>
						</fieldset>

						{/* Always mounted, so a screen reader announces the hint when its text appears. */}
						<p role="status" className="text-ui-sm text-text-tertiary empty:hidden">
							{filters.search.trim().length > CONNECTION_SEARCH_MAX ? t("page.searchTruncated", { max: CONNECTION_SEARCH_MAX }) : ""}
						</p>

						{/* A refresh failed behind a list already on screen: the rows stay, and this says they may
						    be stale. A refused refresh answers the same on every retry, so it offers no retry. */}
						{stale ? (
							<div
								data-slot="connectors-stale"
								role="status"
								className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border px-4 py-1.5 text-ui-sm text-text-secondary"
							>
								<span className="flex items-center gap-2">
									<CircleAlert className="size-3.5 shrink-0" aria-hidden />
									{refusal === "sign-in" ? t("page.staleSession") : refusal ? t("page.staleAccess") : t("page.staleFailed")}
								</span>
								{!refusal ? (
									<Button
										variant="ghost"
										size="xs"
										onClick={() => {
											void board.refetch();
											void list.query.refetch();
										}}
									>
										{t("page.retry")}
									</Button>
								) : null}
							</div>
						) : null}

						{list.rows.length > 0 ? (
							// Dim while a new filter's answer resolves: the rows on screen are the previous filter's.
							<div className={cn(list.isPlaceholderData && "opacity-60")} aria-busy={list.isPlaceholderData || undefined}>
								<ConnectionsTable
									rows={list.rows}
									actions={rowActions}
									pendingIds={pendingIds}
									highlightId={accountParam ? `cloud:${accountParam}` : null}
									footer={<ListFooter list={list} />}
								/>
							</div>
						) : filtered ? (
							<div className="space-y-3">
								<FilterEmpty className="border" noun={t("page.noun")} onClear={resetFilters} />
								{requestable ? (
									<p data-slot="connectors-request-hint" className="text-center text-ui-sm text-text-secondary">
										{t("filtered.requestHint", { name: REQUESTABLE_CLOUD_NAMES[requestable] })}{" "}
										<Button variant="link" size="sm" className="h-auto px-0 text-ui-sm" onClick={() => openRequest(requestable)}>
											{t("filtered.requestAction", { name: REQUESTABLE_CLOUD_NAMES[requestable] })}
										</Button>
									</p>
								) : null}
							</div>
						) : null}
					</>
				)}
			</div>

			<Dialog open={windowOpen} onOpenChange={(open) => (open ? undefined : closeWindow())}>
				<ConnectDialogContent wide={wide}>{windowContent}</ConnectDialogContent>
			</Dialog>

			{/* The disconnect confirmation, above the window. For a cloud account it names the projects
			    that use it first, and asks for the typed confirmation when there are any. */}
			<ConnectorsDisconnectDialog
				target={disconnectTarget}
				onClose={() => navigate("replace", { [DISCONNECT_PARAM]: null })}
				mutation={disconnect}
			/>
			<ConfirmAction
				open={agentDisconnectId !== null && agentDisconnecting !== null}
				onOpenChange={(open) => {
					if (!open) navigate("replace", { [DISCONNECT_PARAM]: null });
				}}
				title={t("agentDisconnect.title", { name: agentDisconnecting?.identity.name ?? "" })}
				description={t("agentDisconnect.description", { name: agentDisconnecting?.identity.name ?? "", org: orgName })}
				confirmLabel={t("agentDisconnect.confirm")}
				pendingLabel={t("disconnect.pending")}
				severity={{ level: "confirm" }}
				mutation={disconnectAgentMutation}
				variables={agentDisconnecting ? { grantId: agentDisconnecting.grantId } : null}
			/>
		</>
	);
}
