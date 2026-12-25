"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { asGitProvider } from "@/lib/connectors/git-providers";
import {
	deleteProviderToken,
	disconnectCloudAccount,
	verifyCloudAccount,
} from "@/app/server/actions/identities";
import {
	type CloudAccount,
	deleteConnectorCredential,
	type ConnectorWithConnection,
} from "@/app/server/actions/connectors";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";
import { boardRefusalOf, connectorKeys } from "@/components/connectors/connectors-board";
import { useConnectorsQuery } from "@/lib/query/use-connectors-query";
import { orpc } from "@/lib/rpc/client";
import { ConnectorsSkeleton } from "@/components/connectors/connectors-skeleton";
import { ConnectorCard } from "@/components/connectors/connector-card";
import { ConnectorRow } from "@/components/connectors/connector-row";
import { ConnectorDetailSheet } from "@/components/connectors/connector-detail-sheet";
import {
	ConnectorsDisconnectDialog,
	type DisconnectTarget,
} from "@/components/connectors/connectors-disconnect-dialog";
import { connectorToolbarFacets } from "@/components/connectors/connectors-facets";
import {
	LINK_ERROR_PARAM,
	gitLinkFailureMessage,
	linkCallbackFailureMessage,
	linkErrorCallbackURL,
} from "@/components/connectors/connectors-link-error";
import {
	CONNECTOR_SEARCH_MAX,
	DEFAULT_CONNECTOR_FILTERS,
	GROUP_META,
	acceptsNewConnections,
	buildConnectorsView,
	connectorState,
	githubAppInstallHref,
	listedConnectors,
	offersGitHubAppInstall,
	normalizeConnectorQuery,
} from "@/components/connectors/connectors-query";
import {
	GITHUB_APP_PARAM,
	type GitHubAppReturn,
	githubAppNotice,
	parseGitHubAppReturn,
} from "@/components/connectors/github-app-notice";
import { ApiKeyConnection } from "@/components/connectors/api-key-connection";
import {
	ConnectSheetHeader,
	useCloudConnect,
} from "@/components/cloud-connect/use-cloud-connect";
import { getConnectorProviderBySlug } from "@/lib/connectors/registry.generated";
import { connectRoute } from "@/lib/connectors/helpers";
import { connectorGroupCopy, type ConnectorsT } from "@/components/connectors/connectors-facets";
import { hrefWithParamPatch, readViewParam } from "@/lib/query/view-url-params";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useHydrated } from "@repo/ui/use-hydrated";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useConnectorFilters } from "@/lib/stores/use-connector-filters";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { EmptyState } from "@repo/ui/empty";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { Sheet, SheetContent } from "@repo/ui/sheet";
import {
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
} from "@repo/ui/table";
import { ViewToggle, type ViewMode } from "@repo/ui/view-toggle";
import { cn } from "@repo/ui/utils";
import { authClient } from "@/lib/auth/client";
import { track, captureException } from "@/lib/analytics/track";
import { BookOpen, CircleAlert, Plug } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

interface ConnectorsPageProps {
	orgSlug: string;
}

/** The param that carries the board's layout. Absent is the card grid, the default. */
const VIEW_PARAM = "view";

/** The param a link uses to open a connector's connect flow on arrival. */
const CONNECT_PARAM = "connect";

/**
 * Removes what `target` names, through the one action that owns it. ONE dialog dispatches to
 * three actions: a git link (`deleteProviderToken`), an api_key credential
 * (`deleteConnectorCredential`), or a cloud account (`disconnectCloudAccount`, whose provider is
 * the stored row's). A connector none of them owns is refused here rather than reported done.
 */
function disconnectConnector(target: DisconnectTarget): Promise<ActionResult<unknown>> {
	const { integration, identityId } = target;
	if (integration.category === "git") {
		return deleteProviderToken({ provider: asGitProvider(integration.slug) });
	}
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
	if (integration.auth_method === "api_key") {
		return deleteConnectorCredential({ slug: integration.slug });
	}
	return Promise.resolve({
		ok: false,
		error: {
			kind: "conflict",
			message: `${integration.name} cannot be disconnected from here. Contact support.`,
		},
	});
}

/**
 * What a `?connect=<slug>` link resolved to, once the board could say: the connector whose connect
 * flow to open, or the sentence for why none is opened.
 */
type ConnectLink =
	| { kind: "open"; integration: ConnectorWithConnection }
	| { kind: "manage"; integration: ConnectorWithConnection }
	| { kind: "refused"; message: string };

/**
 * Resolves a connect link against the board. A link is opened only where the board's own Connect
 * button would be live: the connector is listed, takes a new connection on this deployment, is
 * neither coming soon nor unavailable on this instance, and the viewer may manage connections.
 * Anything else is a sentence, so a link that does nothing still says why.
 */
function resolveConnectLink(
	t: ConnectorsT,
	integration: ConnectorWithConnection | undefined,
	offeredClouds: readonly string[],
	platformConfigured: boolean,
	canManage: boolean,
): ConnectLink {
	if (!integration) {
		return { kind: "refused", message: t("link.unknown") };
	}
	// GitHub: the link (the CLI's and the agents' refusal points here, GIT-G3) opens the GitHub sheet,
	// where the installation is read and its one action is offered — or, with no App on this
	// instance yet, where an instance admin creates it and everyone else reads who can (GIT-G8; the
	// registration callback returns here too). It never sends anyone to GitHub on arrival. Reading
	// the sheet needs no permission.
	if (integration.github_app) {
		return { kind: "manage", integration };
	}
	if (!acceptsNewConnections(integration, offeredClouds)) {
		return {
			kind: "refused",
			message: t("link.notOffered", { name: integration.name }),
		};
	}
	const { health } = connectorState(integration, platformConfigured);
	if (health === "coming_soon") {
		return { kind: "refused", message: t("link.comingSoon", { name: integration.name }) };
	}
	if (health === "unavailable") {
		return { kind: "refused", message: t("link.unavailable", { name: integration.name }) };
	}
	if (!canManage) return { kind: "refused", message: MANAGE_DENIED_REASON };
	return { kind: "open", integration };
}

/**
 * The connectors board (`/{org}/~/connectors`): the catalog in its groups, each connector with its
 * state and its one action, the manage sheet, the connect sheets and the disconnect confirmation.
 *
 * WHAT IT RENDERS FROM. One read, `connectors.board`: the rows for the link's filter, the facet
 * counts, the catalog with this organization's connections, whether the viewer may manage them
 * (`canManage`), and the clouds a new connection is accepted for (`offeredClouds`). The page keeps
 * no list of clouds and no permission rule of its own.
 */
export function ConnectorsPage({ orgSlug }: ConnectorsPageProps) {
	const t = useTranslations("connectors");
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const hydrated = useHydrated();

	// The layout is part of the link (`?view=table`), like the filters: a refresh, Back and a
	// pasted URL all reproduce it. It used to be component state and reset to cards on every load.
	const viewMode: ViewMode =
		readViewParam(searchParams, VIEW_PARAM) === "table" ? "table" : "card";
	/** Writes the layout into the URL; the card grid, the default, removes the param. */
	const setViewMode = (mode: ViewMode) => {
		router.replace(
			hrefWithParamPatch(pathname, searchParams.toString(), {
				[VIEW_PARAM]: mode === "card" ? null : mode,
			}),
			{ scroll: false },
		);
	};

	const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
	const [detailOpen, setDetailOpen] = useState(false);

	// ── The console filter standard (lib/query/README.md → "Server-side filters") ──────────
	// store → URL sync → debounce → normalize → the read's input (its key).
	const filters = useConnectorFilters((s) => s.filters);
	const setFilter = useConnectorFilters((s) => s.set);
	const patchFilters = useConnectorFilters((s) => s.patch);
	const resetFilters = useConnectorFilters((s) => s.reset);
	const { inputRef, shortcut } = useListSearchShortcut();
	const urlRead = useFilterUrlSync(useConnectorFilters, DEFAULT_CONNECTOR_FILTERS);
	// `urlRead`: a search the link carried lands at once; only typing is debounced (#5861).
	const debouncedSearch = useDebouncedValue(filters.search, 250, { urlRead });
	const query = useMemo(
		() => normalizeConnectorQuery({ ...filters, search: debouncedSearch }),
		[filters, debouncedSearch],
	);

	// Deep-link: `?type=cloud` (from the overview "Add new → Cloud") lands filtered to Clouds.
	// Declared after the URL sync so the store is already hydrated from the URL when it runs.
	const typeHandledRef = useRef(false);
	useEffect(() => {
		if (typeHandledRef.current) return;
		typeHandledRef.current = true;
		if (searchParams.get("type") === "cloud") patchFilters({ groups: ["clouds"] });
		// eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only deep link
	}, []);

	// A git link that failed at the provider or in the OAuth callback comes back HERE (the connect
	// flow's `errorCallbackURL`) with `?link_error=<provider>&error=<code>`. Say why once, then take
	// the params off the URL so a refresh does not say it again. Before this, a failed Bitbucket
	// link landed on Better Auth's own error page and the person saw nothing about it.
	const linkErrorHandledRef = useRef(false);
	useEffect(() => {
		if (linkErrorHandledRef.current) return;
		linkErrorHandledRef.current = true;
		const message = linkCallbackFailureMessage(new URLSearchParams(searchParams.toString()));
		if (message === null) return;
		const provider = searchParams.get(LINK_ERROR_PARAM);
		captureException(new Error(`git link callback failed: ${searchParams.get("error") ?? "no code"}`), {
			area: "connectors",
			provider: provider ?? "unknown",
		});
		toast.error(message);
		router.replace(
			hrefWithParamPatch(pathname, searchParams.toString(), {
				[LINK_ERROR_PARAM]: null,
				error: null,
				error_description: null,
			}),
			{ scroll: false },
		);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only: the URL the callback returned to
	}, []);

	// The board for this filter: prefetched by the route for the link's filter, live through the
	// `connectors` topic (no poll). The selection and the facet counts are the server's.
	const board = useConnectorsQuery(query);
	const canManage = board.data?.canManage ?? false;
	const platformConfigured = useMemo(
		() => board.data?.platformConfigured ?? {},
		[board.data],
	);
	// The clouds a NEW connection is accepted for, as the server answered. Nothing here keeps a
	// list of its own, so the page cannot offer a Connect the server would refuse.
	const offeredClouds = useMemo(() => board.data?.offeredClouds ?? [], [board.data]);
	const catalog = useMemo(() => board.data?.integrations ?? [], [board.data]);
	// The connectors this board lists (`listedConnectors`): the catalog, less a connector that
	// only works from a cluster in a cloud that is not offered here.
	const integrations = useMemo(
		() => listedConnectors(catalog, offeredClouds),
		[catalog, offeredClouds],
	);
	// The rows, the facet counts and the catalog's size (which only tells the two empty states
	// apart — it is never drawn). They are the server's while every catalog row is
	// listed. When one was left out they are rebuilt from the listed rows for the SAME query, by
	// the same pure builder the server ran — so a count never includes a connector that is not on
	// the board, and the facets still come from the unfiltered (listed) universe.
	const view = useMemo(() => {
		if (!board.data) return null;
		if (integrations.length === catalog.length) return board.data.view;
		return buildConnectorsView(integrations, board.data.view.query, platformConfigured);
	}, [board.data, integrations, catalog, platformConfigured]);
	const rows = view?.rows ?? [];
	const facets = view?.facets ?? { groups: [], health: [], vendors: [] };
	const total = view?.total ?? 0;

	// Cloud connect flow (AWS/GCP/Azure/extra) — shared with the create-project cloud picker. Its
	// saves invalidate the board themselves, so the route is not refreshed when a sheet closes.
	const cloudConnect = useCloudConnect({ integrations, refreshRouteOnClose: false });

	const [apiKeySlug, setApiKeySlug] = useState<string | null>(null);
	const [disconnectTarget, setDisconnectTarget] = useState<DisconnectTarget | null>(null);
	const [connectingSlug, setConnectingSlug] = useState<string | null>(null);

	// ── Writes (ADR 0005 D4): each invalidates every key that shows what it changed ───────────
	const reverify = useActionMutation(verifyCloudAccount, {
		invalidates: connectorKeys(),
		onSuccess: (result) => {
			// The reason a verification failed is the account's own `lastError`, which the manage
			// sheet prints under the account once the board has re-read. It is not repeated here.
			if (result.verified) toast.success(t("page.verified"));
			else toast.error(t("page.verifyFailed"));
		},
	});
	const disconnect = useActionMutation(disconnectConnector, {
		// A disconnected cloud account also leaves its projects without one, so they are re-read.
		invalidates: [...connectorKeys(), orpc.workspace.projects.key()],
		onSuccess: (_data, target) => {
			toast.success(t("page.disconnected", { name: target.integration.name }));
		},
	});

	// The selected connector is derived from the live list (by slug) so the manage sheet reflects
	// fresh data after any change (disconnect / rename / add — or one another member made).
	const selectedIntegration = useMemo(
		() => integrations.find((i) => i.slug === selectedSlug) ?? null,
		[integrations, selectedSlug],
	);

	/** Looks up a connector by slug — used to glyph the connect-sheet headers. */
	const bySlug = (slug: string | null | undefined) =>
		slug ? integrations.find((i) => i.slug === slug) : undefined;

	/**
	 * The connect flow's own UI state: a git connector's row spins, an api-key connector's sheet
	 * opens. Split from `runConnect` so the `?connect=` deep link can set it while rendering.
	 */
	const markConnecting = (integration: ConnectorWithConnection) => {
		const route = connectRoute(integration);
		if (route === "git") setConnectingSlug(integration.slug);
		else if (route === "api_key") setApiKeySlug(integration.slug);
	};

	/** The connect flow's side effects, for a connector `markConnecting` has already marked. */
	const runConnect = async (integration: ConnectorWithConnection) => {
		const slug = integration.slug;
		track("connector_connect_started", { provider: slug, category: integration.category });

		// Route by connect flow, category-first. A chain of `if`s here previously let the token clouds
		// (category `cloud`, auth_method `api_key`) fall into the api_key branch and open a blank sheet.
		switch (connectRoute(integration)) {
			case "git": {
				// GitHub with nothing installed (or a request waiting, from "Install on a different
				// account"): Connect is the App install (GIT-G3). The console's install route checks the
				// person may manage connectors, keeps a single-use state and sends them to GitHub; the
				// callback returns them here. With the App installed, this is Reconnect: the person's own
				// link is renewed below, as on every git provider.
				if (offersGitHubAppInstall(integration) || integration.github_app?.kind === "pending_owner") {
					window.location.assign(githubAppInstallHref(`/${orgSlug}/~/connectors`));
					return;
				}
				try {
					const provider = asGitProvider(slug);
					// ABSOLUTE, not relative. Better Auth validates a callbackURL against trustedOrigins:
					// an absolute URL matches by ORIGIN (window.location.origin is trusted), while a
					// RELATIVE one is checked against an allow-list regex whose char class excludes `~` —
					// so `/${org}/~/connectors` (the org tilde-route) 403s as INVALID_CALLBACK_URL. This
					// only surfaced on link (the origin check runs when a session cookie is present),
					// which is why login worked but Connect didn't.
					const callbackURL = `${window.location.origin}/${orgSlug}/~/connectors`;
					// `oauth2.link` was deleted in 1.7; generic providers link through linkSocial like any
					// other. GitHub asks for no extra scope (D7, GIT-G3): repository access comes from the
					// App, and the link is the person's identity only.
					// A failure in the round trip (the provider, or Better Auth's callback) returns here
					// with the reason in the URL, which the effect above turns into a toast. Without it,
					// Better Auth sends the person to its own error page and the board never hears.
					const errorCallbackURL = linkErrorCallbackURL(callbackURL, provider);
					const { error } = await authClient.linkSocial({ provider, callbackURL, errorCallbackURL });
					// A successful link auto-redirects (Better Auth's redirect plugin), so reaching here
					// with an `error` — or a thrown exception — is always a failure. Hand the FULL error
					// object to the catch so the report keeps its status and code.
					if (error) throw error;
				} catch (err) {
					// The report gets the whole failure; the person gets a sentence chosen from it
					// (`gitLinkFailureMessage`), the same one the repository selector shows.
					captureException(err, { area: "connectors", provider: slug });
					toast.error(gitLinkFailureMessage(integration.name, err));
				} finally {
					setConnectingSlug(null);
				}
				return;
			}
			case "cloud":
				// aws/gcp/azure AND the token clouds → the shared sheet.
				await cloudConnect.openConnect(integration);
				return;
			case "api_key":
				// Its sheet is the whole flow, and `markConnecting` opened it.
				return;
		}
	};

	/**
	 * Initiates the connect flow (or adds another cloud account). A no-op for a viewer who may not
	 * manage connections and for a cloud that takes no new connection: both controls are drawn
	 * disabled or not at all, and this is the same rule for anything that reaches it another way.
	 */
	const handleConnect = async (integration: ConnectorWithConnection) => {
		if (!canManage || !acceptsNewConnections(integration, offeredClouds)) return;
		setDetailOpen(false);
		markConnecting(integration);
		await runConnect(integration);
	};

	/**
	 * Re-runs one cloud account's setup from its row in the manage sheet: the connect sheet for that
	 * account, filled in with its identifiers. The same rule as connecting: managers only, offered
	 * clouds only.
	 */
	const handleResetupAccount = (integration: ConnectorWithConnection, account: CloudAccount) => {
		if (!canManage || !acceptsNewConnections(integration, offeredClouds)) return;
		setDetailOpen(false);
		cloudConnect.openResetup(integration, account);
	};

	/** Opens the manage sheet for one connector. */
	const openManage = (integration: ConnectorWithConnection) => {
		setSelectedSlug(integration.slug);
		setDetailOpen(true);
	};

	// Deep-link: `?connect=<slug>` (e.g. from elench's connect action) auto-opens the connect sheet
	// once, then clears the param so a refresh doesn't reopen it. Waits for the board, which says
	// what the connector is, whether it can be connected here and whether the viewer may.
	//
	// The link is resolved WHILE RENDERING, once (React's "adjust state while rendering" form:
	// `connectLink` leaves `undefined` the first time it is set), and its UI state is marked there;
	// the effect then clears the param and runs the flow's side effects — or says why it runs none.
	const connectParam = searchParams.get(CONNECT_PARAM);
	const [connectLink, setConnectLink] = useState<ConnectLink | undefined>(undefined);
	if (connectLink === undefined && board.data && connectParam) {
		const resolved = resolveConnectLink(
			t,
			integrations.find((i) => i.slug === connectParam),
			offeredClouds,
			platformConfigured[connectParam] ?? true,
			canManage,
		);
		setConnectLink(resolved);
		if (resolved.kind === "open") markConnecting(resolved.integration);
		else if (resolved.kind === "manage") openManage(resolved.integration);
	}
	const connectHandledRef = useRef(false);
	useEffect(() => {
		if (connectHandledRef.current || connectLink === undefined) return;
		connectHandledRef.current = true;
		// Only the link's own param is removed: the filters and the layout it arrived with stay.
		router.replace(
			hrefWithParamPatch(pathname, searchParams.toString(), { [CONNECT_PARAM]: null }),
			{ scroll: false },
		);
		if (connectLink.kind === "open") void runConnect(connectLink.integration);
		else if (connectLink.kind === "refused") toast.info(connectLink.message);
		// runConnect, pathname and searchParams are intentionally excluded — the ref makes this run once.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [connectLink, router]);

	// The GitHub App install's return (`?github_app=<outcome>`, GIT-G3): once the board has loaded, say
	// how the install ended, open the GitHub sheet when there is something new in it, and remove the
	// param so a refresh does not say it twice. The value is untrusted: an unknown one is dropped.
	//
	// The same split as `?connect=`: the sheet is opened WHILE RENDERING, once (`githubReturn` leaves
	// `undefined` the first time it is set), and the effect does the rest — the toast and the URL.
	const githubAppParam = searchParams.get(GITHUB_APP_PARAM);
	const [githubReturn, setGitHubReturn] = useState<
		{ github: ConnectorWithConnection | undefined; outcome: GitHubAppReturn | null } | undefined
	>(undefined);
	if (githubReturn === undefined && board.data && githubAppParam !== null) {
		const outcome = parseGitHubAppReturn(githubAppParam);
		const github = integrations.find((i) => i.slug === "github");
		setGitHubReturn({ github, outcome });
		if (github && (outcome === "bound" || outcome === "pending_owner")) openManage(github);
	}
	const githubAppHandledRef = useRef(false);
	useEffect(() => {
		if (githubAppHandledRef.current || githubReturn === undefined) return;
		githubAppHandledRef.current = true;
		router.replace(hrefWithParamPatch(pathname, searchParams.toString(), { [GITHUB_APP_PARAM]: null }), {
			scroll: false,
		});
		const { github, outcome } = githubReturn;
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
			? {
					label: t("page.retry"),
					onClick: () => window.location.assign(githubAppInstallHref(`/${orgSlug}/~/connectors`)),
				}
			: undefined;
		if (notice.tone === "success") toast.success(notice.sentence);
		else if (notice.tone === "info") toast.info(notice.sentence);
		else toast.error(notice.sentence, retry ? { action: retry } : undefined);
		// pathname and searchParams are intentionally excluded — the ref makes this run once.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [githubReturn, router, orgSlug]);

	/** Re-runs a failed cloud verification with the stored configuration (no re-entry). */
	const handleReverify = (integration: ConnectorWithConnection) => {
		const identityId = integration.reverify_identity_id;
		if (!identityId || !canManage || reverify.isPending) return;
		setConnectingSlug(integration.slug);
		reverify.mutate({ identityId }, { onSettled: () => setConnectingSlug(null) });
	};

	/** Re-verifies one specific cloud account from the manage sheet (a provider can hold several, and
	 *  only some of them may be broken). Settles either way; a failure was already reported. */
	const handleReverifyAccount = async (identityId: string) => {
		await reverify.mutateAsync({ identityId }).catch(() => undefined);
	};

	// ── The four renders a read can have: pending, refused, failed, data ─────────────────────
	// A failed read is never shown as an empty board, nor as a skeleton that never ends.
	if (board.isPending) return <ConnectorsSkeleton />;
	// Which refusal, if the read was refused: a session that ended is not a role that does not
	// include connectors, and the two used to share one "Sign in again" sentence that was wrong
	// for the second.
	const refusal = board.isError ? boardRefusalOf(board.error) : null;
	if (board.isError && board.data === undefined) {
		return refusal ? (
			<RegionRefusal refusal={refusal} subject={t("page.noun")} />
		) : (
			<RegionError
				title={t("page.failedTitle")}
				description={t("page.failedDescription")}
				onRetry={() => void board.refetch()}
			/>
		);
	}

	const filtered = Object.keys(view?.query ?? {}).length > 0;

	return (
		<>
			<div className="space-y-6">
				{/* Said once for the page: every Connect below is drawn disabled for this viewer, and a
				    column of disabled buttons with the reason behind a hover is not how a person should
				    find out that the board is read-only for them. */}
				{!canManage && (
					<p
						role="note"
						data-slot="connectors-read-only"
						className="-mt-2 rounded-md border px-4 py-1.5 text-ui-sm text-text-secondary"
					>
						{t("page.readOnly")} {MANAGE_DENIED_REASON}
					</p>
				)}

				{/* Disabled until React has hydrated: before that, a keystroke lands in server HTML that
				    hydration then resets — the search the user typed (or a facet they opened) would be
				    silently dropped. Native `disabled` on the fieldset covers every control in the bar. */}
				<fieldset disabled={!hydrated} className="m-0 min-w-0 border-0 p-0">
					{/* One row (polish-wave spec §3): search, Status · Group · Vendor, Reset · N, then
					    the view toggle and the docs link on the far right. No title, no description
					    line and no count: the breadcrumb names the page, and the catalog is a bounded
					    list (list-standard/connectors.json) the standard draws no list-size pill for. */}
					<ListToolbar
						search={{
							value: filters.search,
							onChange: (value) => setFilter("search", value),
							placeholder: t("page.searchPlaceholder"),
							// "Search connectors" — the ACCESSIBLE NAME is the stable e2e hook, and the
							// connector specs target it. Placeholder copy is presentation and may move; the
							// a11y name must not, or a copy edit silently reds the gating hero path.
							ariaLabel: t("page.searchLabel"),
							inputRef,
							shortcut,
						}}
						facets={connectorToolbarFacets(filters, setFilter, facets, t)}
						reset={{
							count: countActiveFilters(filters, DEFAULT_CONNECTOR_FILTERS),
							onReset: resetFilters,
						}}
						view={<ViewToggle value={viewMode} onChange={setViewMode} />}
						actions={
							<a
								href="/docs/concepts/connectors"
								target="_blank"
								rel="noopener noreferrer"
								title={t("page.whatAre")}
								aria-label={t("page.whatAre")}
								className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/20 text-muted-foreground transition-colors hover:text-foreground"
							>
								<BookOpen className="size-4" aria-hidden />
							</a>
						}
					/>
				</fieldset>

				{/* Always mounted, so a screen reader announces the hint when its text appears. */}
				<p role="status" className="-mt-4 text-ui-sm text-text-tertiary empty:hidden">
					{filters.search.trim().length > CONNECTOR_SEARCH_MAX
						? t("page.searchTruncated", { max: CONNECTOR_SEARCH_MAX })
						: ""}
				</p>

				{/* A refresh failed behind a board already on screen (a live update, a refocus): the
				    cards stay — they are the last good answer — and this line says they may be stale.
				    A REFUSED refresh (the session ended, access was withdrawn) answers the same on every
				    retry, so it says which of the two it was and offers no "Try again" that cannot work. */}
				{board.isError && board.data !== undefined && (
					<div
						data-slot="connectors-stale"
						role="status"
						className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-4 py-1.5 text-ui-sm text-text-secondary"
					>
						<span className="flex items-center gap-2">
							<CircleAlert className="size-3.5 shrink-0" aria-hidden />
							{refusal === "sign-in"
								? t("page.staleSession")
								: refusal
									? t("page.staleAccess")
									: t("page.staleFailed")}
						</span>
						{!refusal && (
							<Button variant="ghost" size="xs" onClick={() => void board.refetch()}>
								{t("page.retry")}
							</Button>
						)}
					</div>
				)}

				{/* Dim while a new filter's answer is resolving — keepPreviousData keeps the previous
				    rows on screen instead of flashing a skeleton. */}
				<div
					className={cn("space-y-6", board.isPlaceholderData && "opacity-60")}
					aria-busy={board.isPlaceholderData || undefined}
				>
					{GROUP_META.map((group) => {
						const items = rows.filter((i) => i.group === group.id);
						if (items.length === 0) return null;
						const connected = items.filter((i) => i.connected).length;
						const Icon = group.icon;
						const copy = connectorGroupCopy(t, group.id);
						return (
							<section key={group.id} className="space-y-3.5">
								<div className="flex items-center gap-3">
									<span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/20 text-muted-foreground">
										<Icon className="size-3.5" aria-hidden />
									</span>
									<SectionHeading level={2} title={copy.label} />
									<a
										href={group.docsHref}
										target="_blank"
										rel="noopener noreferrer"
										title={copy.learn}
										// The name is an attribute, not an `sr-only` span: that span is
										// absolutely positioned, the shell's <main> is not a positioned
										// ancestor, so a span this far down the board escaped main's
										// clip and made the document itself scroll (audit R3).
										aria-label={copy.learn}
										className="text-text-tertiary transition-colors hover:text-foreground"
									>
										<BookOpen className="size-3.5" aria-hidden />
									</a>
									<span className="hidden max-w-[52ch] text-xs text-muted-foreground md:inline">
										{copy.description}
									</span>
									<span className="ml-auto shrink-0 font-mono text-ui-2xs text-muted-foreground">
										{t("page.connectedCount", { count: connected })}
									</span>
								</div>

								{viewMode === "card" ? (
									<div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(280px,1fr))]">
										{items.map((integration) => (
											<ConnectorCard
												key={integration.id}
												integration={integration}
												canManage={canManage}
												platformConfigured={
													platformConfigured[integration.slug] ?? true
												}
												offered={acceptsNewConnections(integration, offeredClouds)}
												isConnecting={
													connectingSlug === integration.slug ||
													cloudConnect.connectingSlug === integration.slug
												}
												onConnect={() => handleConnect(integration)}
												onManage={() => openManage(integration)}
												onReverify={() => handleReverify(integration)}
											/>
										))}
									</div>
								) : (
									<div className="overflow-hidden rounded-xl border border-border/60">
										<Table>
											<TableHeader>
												<TableRow className="hover:bg-transparent">
													<TableHead>{t("page.columns.connector")}</TableHead>
													<TableHead>{t("page.columns.status")}</TableHead>
													<TableHead>{t("page.columns.details")}</TableHead>
													<TableHead className="text-right">{t("page.columns.action")}</TableHead>
												</TableRow>
											</TableHeader>
											<TableBody>
												{items.map((integration) => (
													<ConnectorRow
														key={integration.id}
														integration={integration}
														canManage={canManage}
														platformConfigured={
															platformConfigured[integration.slug] ?? true
														}
														offered={acceptsNewConnections(integration, offeredClouds)}
														isConnecting={
															connectingSlug === integration.slug ||
															cloudConnect.connectingSlug === integration.slug
														}
														onConnect={() => handleConnect(integration)}
														onManage={() => openManage(integration)}
														onReverify={() => handleReverify(integration)}
													/>
												))}
											</TableBody>
										</Table>
									</div>
								)}
							</section>
						);
					})}

					{/* Two different "nothing here"s. A filter that matches nothing offers the way back
					    to the whole board. A catalog with nothing in it is not something a filter did,
					    so it says what a connector is and offers a re-read instead of a Reset that
					    would change nothing. */}
					{rows.length === 0 && (filtered || total > 0) && (
						<FilterEmpty className="border" noun={t("page.noun")} onClear={resetFilters} />
					)}
					{rows.length === 0 && !filtered && total === 0 && (
						<EmptyState
							className="border"
							icon={<Plug />}
							title={t("page.emptyTitle")}
							description={t("page.emptyDescription")}
							action={
								<Button variant="outline" onClick={() => void board.refetch()}>
									{t("page.reload")}
								</Button>
							}
						/>
					)}
				</div>
			</div>

			<ConnectorDetailSheet
				integration={selectedIntegration}
				open={detailOpen}
				onOpenChange={setDetailOpen}
				canManage={canManage}
				platformConfigured={
					selectedIntegration ? (platformConfigured[selectedIntegration.slug] ?? true) : true
				}
				offered={
					selectedIntegration ? acceptsNewConnections(selectedIntegration, offeredClouds) : true
				}
				isConnecting={
					selectedIntegration
						? connectingSlug === selectedIntegration.slug
						: false
				}
				onConnect={() =>
					selectedIntegration && handleConnect(selectedIntegration)
				}
				onDisconnectConnector={() =>
					selectedIntegration &&
					setDisconnectTarget({ integration: selectedIntegration })
				}
				onDisconnectAccount={(identityId) =>
					selectedIntegration &&
					setDisconnectTarget({ integration: selectedIntegration, identityId })
				}
				onReverifyAccount={handleReverifyAccount}
				onResetupAccount={(account) =>
					selectedIntegration && handleResetupAccount(selectedIntegration, account)
				}
			/>

			{cloudConnect.sheets}

			{/* api_key connection sheet. It closes on Done (or on the person's own dismissal), never
			    by itself when the save returns: the form ends on what happened. */}
			<Sheet
				open={!!apiKeySlug}
				onOpenChange={(open) => {
					if (!open) setApiKeySlug(null);
				}}
			>
				<SheetContent
					side="right"
					className="w-full overflow-y-auto p-0 sm:max-w-md"
				>
					{apiKeySlug &&
						(() => {
							const provider = getConnectorProviderBySlug(apiKeySlug);
							const name = provider?.name ?? bySlug(apiKeySlug)?.name ?? t("page.connectorFallback");
							return (
								<>
									<ConnectSheetHeader
										integration={bySlug(apiKeySlug)}
										title={t("page.connectTitle", { name })}
										description={t("page.apiKeyDescription")}
									/>
									<div className="px-6 py-6">
										{provider ? (
											<ApiKeyConnection
												key={provider.slug}
												provider={provider}
												onDone={() => setApiKeySlug(null)}
											/>
										) : (
											// A connector with no credential form in the registry: said in words,
											// where the sheet used to open empty.
											<EmptyState
												className="border"
												icon={<Plug />}
												title={t("page.noFormTitle", { name })}
												description={t("page.noFormDescription")}
											/>
										)}
									</div>
								</>
							);
						})()}
				</SheetContent>
			</Sheet>

			{/* Disconnect confirmation: one dialog for a git link, an api_key credential and a cloud
			    account. For a cloud account it names the projects that use it first. */}
			<ConnectorsDisconnectDialog
				target={disconnectTarget}
				onClose={() => setDisconnectTarget(null)}
				mutation={disconnect}
			/>
		</>
	);
}
