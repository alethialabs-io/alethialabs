"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "the catalogue now ships X" notice on the add-on card (#6537). A catalogue bump does not move a
// pinned or a GitOps-mode install, by design, so this is the only place those installs hear of one.
// The rule for WHEN it shows is `lib/addons/update-notice.ts`; this file only says it.
//
// It OFFERS and never acts on its own: a pinned install gets a one-click "Update pin to X", which is
// the user pressing a button, and a GitOps install gets the file to change, because the repo is
// theirs and Alethia does not rewrite it. A GitOps install on GitHub can also have Alethia open a
// pull request that changes that one field (#6549), which the user reviews and merges. A pull
// request the user closed is said, and only reopened when they press "Open it again".

import { useTranslations } from "next-intl";
import { ShieldAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import type { GitopsBumpResult } from "@/lib/addons/gitops-bump/service";
import type { AddOnUpdateNotice } from "@/lib/addons/update-notice";
import type { GitopsBumpRecord } from "@/types/jsonb.types";

/** The GitOps bump pull request's state for the notice (#6549). */
export interface GitopsBumpView {
	/** The pull request stored on the add-on's row, or null. */
	record: GitopsBumpRecord | null;
	/** The apps repo as `owner/repo` when it is on GitHub, which is where the pull request goes; or null. */
	repo: string | null;
	/** The outcome of the last press in this card, which wins over the stored record. */
	result: GitopsBumpResult | null;
	/** True while a request is in flight. */
	pending: boolean;
	/** Asks for the pull request; `again` only after the user closed the last one. */
	onRequest: (again: boolean) => void;
}

/**
 * The pull request to show: the last press's outcome, else the stored record. Either one counts only
 * when it is for `version`, the version a press would bump to. A pull request for another version
 * belongs to a catalog or pin that has moved on, so it is treated as none, the same rule the Deploy
 * tab's `pullFor` applies (lib/gitops/deploy-status.ts).
 */
function shownPull(
	bump: GitopsBumpView,
	version: string,
): { state: "open" | "merged" | "declined"; number: number; url: string; version: string } | null {
	const r = bump.result;
	if (r && r.status !== "refused" && r.version === version) return { state: r.status, number: r.number, url: r.url, version: r.version };
	const rec = bump.record;
	return rec && rec.version === version ? { state: rec.state, number: rec.number, url: rec.url, version: rec.version } : null;
}

/**
 * The GitOps half of the notice: the pull request, or the button that opens one. `version` is the
 * version the bump moves the file to: the install's pin, else the catalog's (what a deploy seeds).
 */
function GitopsBumpOffer({ bump, version }: { bump: GitopsBumpView; version: string }) {
	const t = useTranslations("projects.addons.update");
	const pull = shownPull(bump, version);
	const refused = bump.result?.status === "refused" ? bump.result : null;
	return (
		<div className="space-y-2" data-testid="gitops-bump">
			{pull && (
				<p>
					{t.rich(`pull.${pull.state}`, {
						number: pull.number,
						version: pull.version,
						link: (chunks) => (
							<a href={pull.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
								{chunks}
							</a>
						),
					})}
				</p>
			)}
			{refused && <p role="alert">{refused.message}</p>}
			{!pull && (
				<Button type="button" size="sm" variant="outline" disabled={bump.pending} onClick={() => bump.onRequest(false)}>
					{t("openPull", { version })}
				</Button>
			)}
			{(!pull || pull.state === "declined") && bump.repo && (
				<p className="text-muted-foreground">
					{t.rich("openedIn", { repo: bump.repo, code: (chunks) => <code>{chunks}</code> })}
				</p>
			)}
			{pull?.state === "declined" && (
				<Button type="button" size="sm" variant="outline" disabled={bump.pending} onClick={() => bump.onRequest(true)}>
					{t("openAgain")}
				</Button>
			)}
		</div>
	);
}

/** Renders the update notice for one installed add-on. `onUpdatePin` is called by the pin button. */
export function AddonUpdateNotice({
  notice,
  addonId,
  name,
  pending,
  onUpdatePin,
  bump,
}: {
  notice: AddOnUpdateNotice;
  addonId: string;
  name: string;
  /** True while a save is in flight — the button is disabled rather than queued. */
  pending: boolean;
  onUpdatePin: (version: string) => void;
  /** GitOps mode: the bump pull request, when the card can request one. */
  bump?: GitopsBumpView;
}) {
  const t = useTranslations("projects.addons.update");
  const code = (chunks: ReactNode) => <code>{chunks}</code>;
  const { security, catalogVersion } = notice;
  // The version a GitOps bump moves the file to: the stored pin, else the catalog's. The same
  // `row.version ?? def.version` the bump itself resolves (lib/addons/gitops-bump/service.ts).
  const bumpVersion = notice.installedVersion ?? catalogVersion;
  // A pin to another version is not the catalog's security release, so the notice must not let the
  // file change it names read as the one that carries that release's fix.
  const pinNotSecurity = security !== null && bumpVersion !== catalogVersion;
  const title = security
    ? t("securityTitle", { name, version: catalogVersion })
    : t("catalogTitle", { name, version: catalogVersion });
  return (
    <Alert
      variant={security ? "destructive" : "default"}
      role="status"
      data-testid="addon-update-notice"
      data-security={security ? "true" : "false"}
    >
      {security ? <ShieldAlert aria-hidden /> : null}
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="space-y-2">
        {notice.kind === "pin-behind" ? (
          <p>
            {t.rich("pinBehind", { version: notice.installedVersion ?? "", code })}
          </p>
        ) : (
          <p>
            {t.rich(bumpVersion !== catalogVersion ? "gitopsPinned" : "gitops", {
              addonId,
              version: bumpVersion,
              code,
            })}
          </p>
        )}
        {notice.kind === "gitops" && pinNotSecurity && (
          <p data-testid="gitops-pin-not-security">
            {t.rich("pinNotSecurity", { catalogVersion, version: bumpVersion, code })}
          </p>
        )}
        {notice.kind === "gitops" && bump && <GitopsBumpOffer bump={bump} version={bumpVersion} />}
        {security && (
          <p>
            {security.summary}{" "}
            <a
              href={security.advisoryUrl}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              {t("advisory")}
            </a>
          </p>
        )}
        {notice.kind === "pin-behind" && (
          <Button
            type="button"
            size="sm"
            variant={security ? "default" : "outline"}
            disabled={pending}
            onClick={() => onUpdatePin(catalogVersion)}
          >
            {t("updatePin", { version: catalogVersion })}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
