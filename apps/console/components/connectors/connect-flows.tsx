"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connect flows that are not a cloud's, each the content of the Connectors page's one window
// (redesign 2026-12-26): an API credential, a git provider's OAuth link or the GitHub App hand-off,
// and an agent. A cloud's flow is `useCloudConnect`'s, shared with the create-project form.
//
// Each flow ends on what happened — saved, saved but not verified, sent to the provider, or why not —
// and closes only when the person closes it.

import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { EmptyState } from "@repo/ui/empty";
import { ExternalLink, Plug } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { AgentIcon } from "@/components/agents/agent-icon";
import { ApiKeyConnection } from "@/components/connectors/api-key-connection";
import {
	ConnectDialogBody,
	ConnectDialogFooter,
	ConnectDialogHeader,
	ConnectorMark,
	connectorDocsHref,
} from "@/components/connectors/connect-dialog-parts";
import { StatusCallout } from "@/components/connectors/connection-ui";
import { gitLinkFailureMessage, linkErrorCallbackURL } from "@/components/connectors/connectors-link-error";
import { githubAppInstallHref } from "@/components/connectors/connectors-query";
import type { AgentApp } from "@/lib/agents/catalog";
import { captureException, track } from "@/lib/analytics/track";
import { authClient } from "@/lib/auth/client";
import { asGitProvider } from "@/lib/connectors/git-providers";
import { getConnectorProviderBySlug } from "@/lib/connectors/registry.generated";

/** An api_key connector's flow: its credential form, or why it has none. */
export function ApiKeyConnectView({
	integration,
	onBack,
	onDone,
}: {
	integration: ConnectorWithConnection;
	onBack?: () => void;
	onDone: () => void;
}) {
	const t = useTranslations("connectors");
	const provider = getConnectorProviderBySlug(integration.slug);
	return (
		<>
			<ConnectDialogHeader
				mark={<ConnectorMark integration={integration} />}
				title={t("api.title", { name: integration.name })}
				description={t("api.description")}
				docsHref={connectorDocsHref(integration)}
				onBack={onBack}
			/>
			<ConnectDialogBody>
				{provider ? (
					<ApiKeyConnection key={provider.slug} provider={provider} onDone={onDone} />
				) : (
					// A connector with no credential form in the registry: said in words, never an empty window.
					<EmptyState
						className="border"
						icon={<Plug />}
						title={t("api.noFormTitle", { name: integration.name })}
						description={t("api.noFormDescription")}
					/>
				)}
			</ConnectDialogBody>
		</>
	);
}

/**
 * Sends the person to their git provider to link their account. A successful link leaves the page
 * (Better Auth redirects back here); a failure in the round trip returns with `?link_error=`, which
 * the page reads into `failure` and shows here. Resolves with the failure sentence when the request
 * never left.
 */
async function linkGitAccount(integration: ConnectorWithConnection, orgSlug: string): Promise<string | null> {
	try {
		const provider = asGitProvider(integration.slug);
		// ABSOLUTE, not relative: Better Auth checks an absolute callback by origin, and a relative one
		// against an allow-list whose character class excludes the `~` of the org route.
		const callbackURL = `${window.location.origin}/${orgSlug}/~/connectors`;
		const errorCallbackURL = linkErrorCallbackURL(callbackURL, provider);
		const { error } = await authClient.linkSocial({ provider, callbackURL, errorCallbackURL });
		// A successful link redirects, so reaching here with an error is always a failure.
		if (error) throw error;
		return null;
	} catch (err) {
		captureException(err, { area: "connectors", provider: integration.slug });
		return gitLinkFailureMessage(integration.name, err);
	}
}

/**
 * A git provider's flow. GitHub with its App not installed hands off to the install; every other git
 * provider (and GitHub on an instance without the App) links the person's own account by OAuth. While
 * the browser leaves, the button reads "Opening X…"; a failure — here, or one the provider returned
 * (`failure`) — is said in the window with Connect again.
 */
export function GitConnectView({
	integration,
	orgSlug,
	failure,
	onBack,
	onClose,
}: {
	integration: ConnectorWithConnection;
	orgSlug: string;
	/** Why the last attempt did not connect, when the provider sent the person back with an error. */
	failure: string | null;
	onBack?: () => void;
	onClose: () => void;
}) {
	const t = useTranslations("connectors");
	const [leaving, setLeaving] = useState(false);
	const [error, setError] = useState<string | null>(failure);
	const installsApp = integration.slug === "github" && integration.github_app?.kind === "not_installed";

	/** Starts the hand-off: the App install, or the OAuth link. */
	const start = async () => {
		setError(null);
		setLeaving(true);
		track("connector_connect_started", { provider: integration.slug, category: integration.category });
		if (installsApp) {
			window.location.assign(githubAppInstallHref(`/${orgSlug}/~/connectors`));
			return;
		}
		const failed = await linkGitAccount(integration, orgSlug);
		if (failed !== null) {
			setError(failed);
			setLeaving(false);
		}
	};

	return (
		<>
			<ConnectDialogHeader
				mark={<ConnectorMark integration={integration} />}
				title={t("git.title", { name: integration.name })}
				docsHref={connectorDocsHref(integration)}
				onBack={onBack}
			/>
			<ConnectDialogBody className="space-y-4">
				{error ? (
					<StatusCallout live variant="error" title={t("git.failedTitle", { name: integration.name })}>
						{error}
					</StatusCallout>
				) : null}
				<p className="text-ui-md leading-relaxed text-text-secondary">
					{installsApp ? t("git.githubIntro") : t("git.intro")}
				</p>
				{installsApp ? null : <p className="text-ui-sm text-text-tertiary">{t("git.personal")}</p>}
			</ConnectDialogBody>
			<ConnectDialogFooter
				start={
					<Button variant="ghost" onClick={onClose}>
						{t("dialog.cancel")}
					</Button>
				}
			>
				<Button pending={leaving} onClick={() => void start()}>
					{leaving
						? t("git.opening", { name: integration.name })
						: error
							? t("git.again")
							: installsApp
								? t("git.install")
								: t("git.continue", { name: integration.name })}
				</Button>
			</ConnectDialogFooter>
		</>
	);
}

/** The CLI's `agent setup --client` value for each catalogue app that has one. Claude on the web has none. */
const AGENT_CLI_CLIENT: Readonly<Record<string, string>> = {
	"claude-code": "claude-code",
	cursor: "cursor",
	codex: "codex",
	"github-copilot": "vscode",
};

/**
 * An agent's flow. An agent connects from its own side — the app signs in to Alethia over OAuth — so
 * the window gives the one command that sets it up (`alethia agent setup --client <x>`), or for an app
 * with no CLI client the setup guide. The connection then appears under Agents; this window does not
 * claim to update by itself, because grants have no live topic.
 */
export function AgentConnectView({ app, onBack, onClose }: { app: AgentApp; onBack?: () => void; onClose: () => void }) {
	const t = useTranslations("connectors");
	const client = AGENT_CLI_CLIENT[app.slug];
	const command = client ? `alethia agent setup --client ${client}` : null;
	return (
		<>
			<ConnectDialogHeader
				mark={
					<span className="flex size-9 shrink-0 items-center justify-center rounded-sm border border-border bg-background">
						<AgentIcon mark={app.mark} icon={null} name={app.name} size={22} decorative />
					</span>
				}
				title={t("agent.title", { name: app.name })}
				description={app.description}
				onBack={onBack}
			/>
			<ConnectDialogBody className="space-y-4">
				<p className="text-ui-md leading-relaxed text-text-secondary">
					{command ? t("agent.cli", { name: app.name }) : t("agent.web", { name: app.name })}
				</p>
				{command ? (
					<div className="flex items-center gap-2 rounded-sm border border-border bg-muted/30 px-3 py-2">
						<code className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text-primary">{command}</code>
						<CopyButton text={command} />
					</div>
				) : null}
				<a
					href={app.docsPath}
					target="_blank"
					rel="noopener noreferrer"
					className="inline-flex items-center gap-1.5 text-ui-sm text-text-secondary underline-offset-2 hover:text-text-primary hover:underline"
				>
					{t("agent.guide")}
					<ExternalLink className="size-3" aria-hidden />
				</a>
				<p className="text-ui-sm text-text-tertiary">{t("agent.after")}</p>
			</ConnectDialogBody>
			<ConnectDialogFooter>
				<Button variant="outline" onClick={onClose}>
					{t("dialog.done")}
				</Button>
			</ConnectDialogFooter>
		</>
	);
}
