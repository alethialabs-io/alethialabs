// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { ConnectorWithConnection } from "@/app/server/actions/connectors";

/**
 * The GitHub connector's meta for an installed App (GIT-G3 canvas, card states 4 and 5): the
 * existing "Org" pill when the App is on a GitHub organization and active, then the account it is
 * installed on. Renders nothing for any other state or connector, so the card and the table row can
 * both place it unconditionally.
 */
export function GitHubAppMeta({ integration }: { integration: ConnectorWithConnection }) {
	const app = integration.github_app;
	if (app?.kind !== "installed") return null;
	const primary = app.installations[0];
	if (!primary) return null;
	const more = app.installations.length - 1;
	return (
		<>
			{primary.accountType === "organization" && primary.status === "active" && (
				<span className="rounded-full border border-border/60 px-1.5 py-0.5">Org</span>
			)}
			<span data-slot="github-app-account" className="text-foreground">
				{primary.accountLogin}
				{more > 0 && <span className="text-muted-foreground"> +{more}</span>}
			</span>
		</>
	);
}
