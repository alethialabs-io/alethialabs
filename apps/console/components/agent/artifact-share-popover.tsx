"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { Building2, Check, Share2, Shield, Users } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { MarkLoader } from "@repo/brand/loader";
import {
  type ArtifactShareAccess,
  type ShareScopeType,
  getArtifactShareAccess,
  listArtifactShares,
  shareArtifact,
  unshareArtifact,
} from "@/app/server/actions/artifact-shares";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { track } from "@/lib/analytics/track";
import { Button } from "@repo/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";

/** A share target's stable key — `${scopeType}:${scopeId ?? ""}`. */
function keyOf(scopeType: ShareScopeType, scopeId: string | null): string {
  return `${scopeType}:${scopeId ?? ""}`;
}

/**
 * The Claude-Code-style "Share" control on a saved artifact: a button + popover to grant it to
 * the whole org, a specific team, or a role. Self-gating — renders nothing unless the caller's
 * org can collaborate (paid, more than one member). Only the artifact's creator sees it.
 */
export function ArtifactSharePopover({ artifactId }: { artifactId: string }) {
  const t = useTranslations("agent.share");
  const [access, setAccess] = useState<ArtifactShareAccess | null>(null);
  const [open, setOpen] = useState(false);
  const [shared, setShared] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  // The artifact whose share targets `shared` holds, for THIS open of the popover; cleared where the
  // popover opens (`onOpenChange` below), so each open reads as loading until its list lands.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const loading = open && loadedFor !== artifactId;

  // Whether the Share UI is available at all (one lookup per artifact view).
  useEffect(() => {
    let cancelled = false;
    void getArtifactShareAccess()
      .then((a) => {
        if (!cancelled) setAccess(a);
      })
      .catch(() => {
        if (!cancelled) setAccess({ canShare: false, teams: [], roles: [] });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Load the current share targets whenever the popover opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void listArtifactShares(artifactId)
      .then((rows) => new Set(rows.map((r) => keyOf(r.scopeType, r.scopeId))))
      .catch(() => new Set<string>())
      .then((next) => {
        if (cancelled) return;
        setShared(next);
        setLoadedFor(artifactId);
      });
    return () => {
      cancelled = true;
    };
  }, [open, artifactId]);

  // The share target an UNSHARE has been requested for. Turning a target off revokes every
  // teammate's access to the artifact in one optimistic click with nothing to undo it, so it asks
  // first (#4280). Turning one ON grants access and is not destructive — it stays a bare click.
  const [pendingUnshare, setPendingUnshare] = useState<{
    scopeType: ShareScopeType;
    scopeId: string | null;
    label: string;
  } | null>(null);

  const applyToggle = useCallback(
    async (scopeType: ShareScopeType, scopeId: string | null) => {
      const k = keyOf(scopeType, scopeId);
      const isOn = shared.has(k);
      setBusy(k);
      setShared((prev) => {
        const next = new Set(prev);
        if (isOn) next.delete(k);
        else next.add(k);
        return next;
      });
      try {
        if (isOn) {
          await unshareArtifact(artifactId, scopeType, scopeId ?? undefined);
        } else {
          await shareArtifact(artifactId, scopeType, scopeId ?? undefined);
        }
        track(isOn ? "elench_artifact_unshared" : "elench_artifact_shared", {
          scope: scopeType,
        });
      } catch {
        // Revert the optimistic flip on failure.
        setShared((prev) => {
          const next = new Set(prev);
          if (isOn) next.add(k);
          else next.delete(k);
          return next;
        });
      } finally {
        setBusy(null);
      }
    },
    [artifactId, shared],
  );

  /** Grant immediately; ask before revoking. */
  const toggle = useCallback(
    (scopeType: ShareScopeType, scopeId: string | null, label: string) => {
      if (shared.has(keyOf(scopeType, scopeId))) {
        setPendingUnshare({ scopeType, scopeId, label });
        return;
      }
      void applyToggle(scopeType, scopeId);
    },
    [applyToggle, shared],
  );

  if (!access?.canShare) return null;

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) setLoadedFor(null);
          setOpen(next);
        }}
      >
        <PopoverTrigger
          render={
            <Button size="sm" variant="outline" className="gap-1.5 rounded-none">
              <Share2 className="h-3.5 w-3.5" />
              {t("share")}
            </Button>
          }
        />
        <PopoverContent align="end" className="w-72 rounded-none p-0">
          <div className="border-b border-border px-3 py-2.5">
            <div className="text-ui-md font-medium text-foreground">
              {t("title")}
            </div>
            <div className="text-ui-xs text-muted-foreground">
              {t("description")}
            </div>
          </div>
          {loading ? (
            <div className="flex items-center gap-2 px-3 py-4 text-ui-sm text-muted-foreground">
              <MarkLoader size="inline" label={t("loading")} />
              <span aria-hidden="true">{t("loadingEllipsis")}</span>
            </div>
          ) : (
            <div className="max-h-[320px] overflow-y-auto py-1">
              <ShareRow
                icon={<Building2 className="h-3.5 w-3.5" />}
                label={t("everyone")}
                sub={t("allMembers")}
                checked={shared.has(keyOf("org", null))}
                busy={busy === keyOf("org", null)}
                onClick={() => toggle("org", null, t("everyoneTarget"))}
              />
              {access.teams.length > 0 && <SectionLabel>{t("teams")}</SectionLabel>}
              {access.teams.map((team) => (
                <ShareRow
                  key={team.id}
                  icon={<Users className="h-3.5 w-3.5" />}
                  label={team.name}
                  checked={shared.has(keyOf("team", team.id))}
                  busy={busy === keyOf("team", team.id)}
                  onClick={() => toggle("team", team.id, team.name)}
                />
              ))}
              {access.roles.length > 0 && <SectionLabel>{t("roles")}</SectionLabel>}
              {access.roles.map((r) => (
                <ShareRow
                  key={r.id}
                  icon={<Shield className="h-3.5 w-3.5" />}
                  label={r.name}
                  checked={shared.has(keyOf("role", r.id))}
                  busy={busy === keyOf("role", r.id)}
                  onClick={() => toggle("role", r.id, r.name)}
                />
              ))}
            </div>
          )}
        </PopoverContent>
      </Popover>

      {/* OUTSIDE the popover on purpose: opening the dialog moves focus, which closes the popover,
          and a confirmation that unmounts with its trigger cannot be answered. */}
      <ConfirmAction
        open={pendingUnshare !== null}
        onOpenChange={(o) => {
          if (!o) setPendingUnshare(null);
        }}
        title={t("stopTitle", { label: pendingUnshare?.label ?? t("thisTarget") })}
        description={t("stopDescription")}
        confirmLabel={t("stopConfirm")}
        severity={{ level: "confirm" }}
        run={() => {
          if (pendingUnshare)
            void applyToggle(pendingUnshare.scopeType, pendingUnshare.scopeId);
        }}
      />
    </>
  );
}

/** A tiny uppercase mono section header inside the popover. */
function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="vx-eyebrow px-3 pb-1 pt-2.5 text-ui-3xs text-muted-foreground">
      {children}
    </div>
  );
}

/** One toggleable share target with a leading icon and a right-aligned check box. */
function ShareRow({
  icon,
  label,
  sub,
  checked,
  busy,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  sub?: string;
  checked: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  const t = useTranslations("agent.share");
  return (
    <button
      type="button"
      // The name carries the ACT, and the act depends on the state. The check box is a bare
      // <span> with no semantics, so "Everyone in org" told a screen reader nothing about whether
      // this row was on or off — and it told the destructive-action audit even less: one name for
      // both directions means the audit can locate a row it is about to SHARE and click it, which
      // performs a `shareArtifact` mutation from a suite whose contract is to open, assert, cancel
      // and prove nothing changed. Only the OFF direction is destructive, so only the OFF
      // direction answers to "Stop sharing with …"; an unshared row cannot be resolved by that
      // entry at all, and the audit withholds instead of mutating. Both forms contain the visible
      // label, so WCAG 2.5.3 holds.
      aria-label={checked ? t("stopWith", { label }) : t("shareWith", { label })}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={onClick}
      className="flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-muted disabled:opacity-60"
    >
      <span className="flex size-6 flex-none items-center justify-center border border-border text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-md text-foreground">
          {label}
        </span>
        {busy ? (
          // `checked` has already flipped optimistically, so it names the direction in flight.
          <span className="block text-ui-2xs text-muted-foreground">
            {checked ? t("sharing") : t("revoking")}
          </span>
        ) : (
          sub && (
            <span className="block text-ui-2xs text-muted-foreground">
              {sub}
            </span>
          )
        )}
      </span>
      {busy ? (
        // The inline [·] mark takes the check box's 16px slot while the change is in flight.
        <MarkLoader
          size="inline"
          label={checked ? t("sharingWith", { label }) : t("revokingFor", { label })}
          className="flex-none text-muted-foreground"
        />
      ) : (
        <span
          className={
            "flex size-4 flex-none items-center justify-center border transition-colors " +
            (checked
              ? "border-foreground bg-foreground text-background"
              : "border-border")
          }
        >
          {checked ? <Check className="h-3 w-3" /> : null}
        </span>
      )}
    </button>
  );
}
