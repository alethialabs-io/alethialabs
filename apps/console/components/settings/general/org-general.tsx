"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · General (organization): Organization profile, Verification exceptions and the Danger
// zone, built to the design signed off on 2026-12-31 (management design `org-settings-2026-12-31/
// general`, Δ1–Δ10). The Defaults panel was removed in #7147: nothing read those values.
//
// #6128: the values arrive with the page (`settings.org` and the exception limit, prefetched by the
// route and hydrated), so the first paint is the loaded page. The form is react-hook-form over the
// SAME zod schema the server action validates (lib/validations/org-general.ts); a save is
// `saveOrgGeneral` through `useActionMutation`.
//
// What the 2026-12-31 freeze decided, and where it lives here:
// - One column (Δ1): the profile panel spans the frame.
// - One save pattern (Δ2): the foot is empty until something changes, then "You have unsaved
//   changes"; after a save "Saved" sits beside the button, and a failure sits there too.
// - A new URL asks first (Δ5): no old address redirects anywhere (there is no slug alias in
//   lib/routing.ts), so saving a changed URL opens "Change the organization's URL?" naming the old
//   and the new address. A URL another organization holds comes back under the field.
// - The Primary address row is gone (Δ6): checkout writes it and nothing read it but this row.
// - Anyone but the owner (Δ8) reads one sentence at the top naming who can change what, the values as
//   text, and in the Danger zone only Leave — the one action they have. The organization plugin grants
//   `organization: ["update", "delete"]` to the OWNER only (lib/authz/org-access-control.ts).
// - Delete (Δ10): while anything still runs in the customer's cloud, the confirmation lists it, by
//   project, with one link each, and offers no typed field; once nothing runs, the typed confirm.
//
// #7204: Leave calls better-auth's `organization.leave` through the mutation contract (`viaAuth`),
// confirmed by `ConfirmAction`; the org's last ACTIVE owner sees it disabled with the reason, the rule
// the auth route applies to `/organization/leave` (member-guards.ts, lib/authz/active-owner.ts).
//
// Every dialog's failure is said inside the dialog (`RegionNotice`), where the person is looking.

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Controller, type FieldPath, useForm } from "react-hook-form";
import {
  deleteOrganization,
  saveOrgGeneral,
} from "@/app/server/actions/org-settings";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useDeleteBlockers } from "@/components/deletion/delete-blockers";
import { FormRootError } from "@/components/forms/form-root-error";
import { useLeavePageGuard } from "@/components/confirm/use-unsaved-guard";
import { RegionError } from "@repo/ui/region-error";
import { OrgAvatar } from "@/components/org/org-avatar";
import { OrgLogoUpload } from "@/components/org/org-logo-upload";
import { GeneralRefusal } from "@/components/settings/general/general-states";
import { viaAuth } from "@/components/settings/members/auth-action";
import { OrgGeneralSkeleton } from "@/components/settings/general/org-general-skeleton";
import { ExceptionLimitSection } from "@/components/settings/general/exception-limit";
import {
  SettingsCardFoot,
  SettingsDangerRow,
  SettingsField,
  SettingsInput,
  SettingsPanel,
  SettingsSection,
  SettingsTextarea,
  settingsControl,
  settingsControlSize,
} from "@/components/settings/settings-ui";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { authClient } from "@/lib/auth/client";
import { toPdpRole } from "@/lib/authz/org-access-control";
import type { OrgSettings } from "@/lib/org/settings";
import { orgHost, orgUrl } from "@/lib/org-url";
import { orgHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { finishSlugDraft, slugifyDraft } from "@/lib/utils/slugify";
import {
  ORG_DESCRIPTION_MAX_LENGTH,
  ORG_NAME_MAX_LENGTH,
  type OrgGeneralInput,
  type OrgGeneralValues,
  orgGeneralSchema,
} from "@/lib/validations/org-general";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { InlineStatus, useInlineStatus } from "@repo/ui/inline-status";
import { Notice } from "@repo/ui/notice";
import { ReadOnlyValue } from "@repo/ui/read-only-value";
import { cn } from "@repo/ui/utils";

/**
 * Where the person lands after leaving `leftOrgId`: their next organization that has an address,
 * else `/dashboard`, which resolves their primary organization or their personal workspace.
 */
function leaveDestination(
  organizations: readonly { id: string; slug: string | null }[],
  leftOrgId: string,
): string {
  const next = organizations.find((o) => o.id !== leftOrgId && o.slug);
  return next?.slug ? orgHref(next.slug) : "/dashboard";
}

/**
 * Whether the caller is the org's last active owner: an owner by `toPdpRole`, and no more than one
 * active member of the org holds that role (the caller's own row is one of them). The same count
 * `removalOwnerRefusal` makes on the server.
 */
function isSoleActiveOwner(
  callerRole: string,
  members: readonly { role: string; status: string }[],
): boolean {
  if (toPdpRole(callerRole) !== "owner") return false;
  const activeOwners = members.filter(
    (m) => m.status === "active" && toPdpRole(m.role) === "owner",
  );
  return activeOwners.length <= 1;
}

/** The form's fields — the keys a server field error may name; the rest go to the root error. */
const FORM_FIELDS: readonly FieldPath<OrgGeneralInput>[] = [
  "name",
  "slug",
  "description",
];

/** The form's values for a settings read. */
function formValues(s: OrgSettings): OrgGeneralInput {
  return {
    name: s.name,
    slug: s.slug,
    description: s.description,
  };
}

/**
 * A field's inline error. `role="alert"` because a server refusal (a URL taken since the page
 * loaded) changes nothing else on screen.
 */
function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    // The error marker beside the error's ink, as the inline status and the limit's field show it.
    <p id={id} role="alert" className="flex items-center gap-1.5 text-ui-xs font-medium text-destructive">
      <span aria-hidden="true" className="size-2 shrink-0 bg-[var(--signal-critical)]" />
      {message}
    </p>
  );
}

/** Bold lead-in for a rich message (`<b>…</b>`). */
function strong(chunks: ReactNode) {
  return <b className="font-medium">{chunks}</b>;
}

/**
 * The org General settings page body. Four renders, never confused (RUBRIC B4): the page (data),
 * the personal workspace's note (an explicit answer, not an empty form), a refusal, and an error
 * with a retry. The skeleton shows only if the server's prefetch did not land.
 */
export function OrgGeneral() {
  const t = useTranslations("settings.general");
  const query = useQuery(
    orpc.settings.org.queryOptions({ retry: retryUnlessRefused }),
  );

  if (query.data === undefined) {
    if (query.isError) {
      const refusal = readRefusalOf(query.error);
      if (refusal) return <GeneralRefusal refusal={refusal} />;
      return (
        <RegionError
          title={t("loadFailed")}
          onRetry={() => void query.refetch()}
        />
      );
    }
    return <OrgGeneralSkeleton />;
  }

  if (query.data.scope === "personal") {
    return (
      <EmptyState
        data-state="personal"
        className="border border-dashed border-border p-6 md:p-6"
        icon={<Building2 size={18} aria-hidden />}
        title={t("personalTitle")}
        description={t("personalDescription")}
      />
    );
  }

  return <OrgGeneralPage settings={query.data.settings} />;
}

/** The page over a loaded org: who the caller is decides what each panel offers. */
function OrgGeneralPage({ settings }: { settings: OrgSettings }) {
  const t = useTranslations("settings.general");
  // What the caller may do here, from the workspace context the layout already hydrated — read from
  // the cache, never fetched for this, so the server render and the first client render agree. An
  // unknown role (no context cached) leaves the controls in place for the server to rule on.
  const context = useQuery(orpc.workspace.context.queryOptions({ enabled: false }));
  const role =
    context.data?.organizations.find((o) => o.id === context.data?.activeOrgId)?.role ?? null;
  const isOwner = role === null || toPdpRole(role) === "owner";
  // Whether the exception limit is still theirs to change (a custom role can grant it), so the
  // sentence at the top names only what they cannot do. Prefetched by the route with the profile.
  const policy = useQuery(orpc.evidence.exceptionPolicy.queryOptions());
  const orgId = context.data?.activeOrgId ?? null;

  return (
    <div>
      {isOwner ? null : (
        <Notice className="mb-5">
          {t.rich(policy.data?.canManage ? "readOnly.profileOnly" : "readOnly.all", { b: strong })}
        </Notice>
      )}
      {isOwner ? <ProfileForm settings={settings} /> : <ProfileReadOnly settings={settings} />}
      <ExceptionLimitSection />
      <DangerZone
        settings={settings}
        role={role}
        isOwner={isOwner}
        orgId={orgId}
        organizations={context.data?.organizations ?? []}
      />
    </div>
  );
}

/** The profile as text, for anyone the organization plugin does not let change it (Δ8). */
function ProfileReadOnly({ settings }: { settings: OrgSettings }) {
  const t = useTranslations("settings.general");
  return (
    <SettingsSection title={t("sections.profile")}>
      <SettingsPanel>
        <div className="py-1">
          <SettingsField label={t("rows.logo.label")}>
            <OrgAvatar name={settings.name} logo={settings.logo} size={56} className="rounded-full" />
          </SettingsField>
          <SettingsField label={t("rows.name.label")}>
            <ReadOnlyValue className="[overflow-wrap:anywhere]">{settings.name}</ReadOnlyValue>
          </SettingsField>
          <SettingsField label={t("rows.slug.label")}>
            <ReadOnlyValue mono>{orgUrl(settings.slug)}</ReadOnlyValue>
          </SettingsField>
          <SettingsField label={t("rows.description.label")}>
            {settings.description ? (
              <ReadOnlyValue>{settings.description}</ReadOnlyValue>
            ) : (
              <ReadOnlyValue className="text-text-tertiary">{t("noDescription")}</ReadOnlyValue>
            )}
          </SettingsField>
        </div>
      </SettingsPanel>
    </SettingsSection>
  );
}

/** The owner's profile form, with the URL confirmation in front of a changed address. */
function ProfileForm({ settings }: { settings: OrgSettings }) {
  const t = useTranslations("settings.general");
  const router = useRouter();
  const queryClient = useQueryClient();
  const ids = {
    name: useId(),
    slug: useId(),
    description: useId(),
  };

  const form = useForm<OrgGeneralInput, unknown, OrgGeneralValues>({
    resolver: zodResolver(orgGeneralSchema),
    defaultValues: formValues(settings),
  });
  const { errors, isDirty, isSubmitting } = form.formState;

  // Another admin's save arrives through the `organization` topic, which refetches this read. A
  // pristine form follows it; a form with edits in it is left alone — the user's edits are not
  // overwritten under their cursor, and their save writes what they see.
  useEffect(() => {
    if (!form.formState.isDirty) form.reset(formValues(settings));
  }, [settings, form]);

  /** Every key that shows this org's name, slug, logo or settings. */
  const orgKeys = [orpc.settings.org.key(), orpc.workspace.context.key()];

  // "Saving…", then "Saved" or the failure, beside the button (Δ2). Only a person's edit clears it:
  // the reset to the saved baseline also notifies watchers, right after the hook says "Saved".
  const status = useInlineStatus();
  const clearStatus = status.reset;
  useEffect(() => {
    const sub = form.watch((_values, { type }) => {
      if (type === "change") clearStatus();
    });
    return () => sub.unsubscribe();
  }, [form, clearStatus]);

  const save = useActionMutation(saveOrgGeneral, {
    invalidates: orgKeys,
    outcome: { on: "inline", status },
    form: { instance: form, fields: FORM_FIELDS },
    // The baseline is what was SAVED, so Save re-disables and the URL field shows the finished
    // slug rather than the draft that was typed.
    onSuccess: (saved, variables) => form.reset({ ...variables, name: saved.name, slug: saved.slug }),
  });

  // A changed URL is asked about first (Δ5). The values wait here while the question is open.
  const [urlChange, setUrlChange] = useState<OrgGeneralValues | null>(null);
  const urlRegion = useRegionNotice();
  const saveUrl = useActionMutation(saveOrgGeneral, {
    // The old address names nothing once this lands: a refetch under it would only paint a refusal
    // before the navigation does. The new address is a new tenant cache, filled by its own server
    // render, so nothing is invalidated.
    invalidates: [],
    // The page reloads at the new address, so nothing on screen would say the change landed (page
    // look 2026-12-31): one short toast, which outlives the navigation, names the new address.
    outcome: { on: "elsewhere", say: (saved) => t("urlChangedToast", { url: orgUrl(saved.slug) }) },
    // A URL another organization holds comes back under the field; anything else stays in the dialog.
    form: { instance: form, fields: FORM_FIELDS },
    region: urlRegion,
    onSuccess: (saved, variables) => {
      form.reset({ ...variables, name: saved.name, slug: saved.slug });
      router.replace(`/${saved.slug}/~/settings/general`);
    },
  });

  /** Runs the confirmed URL change; a refusal the form shows closes the question so it can be read. */
  async function confirmUrlChange(): Promise<boolean> {
    if (urlChange === null) return false;
    try {
      await saveUrl.mutateAsync(urlChange);
      return true;
    } catch {
      if (Object.keys(form.formState.errors).length > 0) setUrlChange(null);
      return false;
    }
  }

  // `mutateAsync` inside `handleSubmit` keeps `isSubmitting` true until the save has settled, so
  // the button stays disabled for the whole round trip — three rapid clicks are one save (F015).
  // A failure is already routed by the mutation (field errors, or the inline status), so it is not
  // rethrown.
  const onSubmit = form.handleSubmit(async (values) => {
    if (save.isPending || saveUrl.isPending) return;
    if (values.slug !== settings.slug) {
      urlRegion.clear();
      setUrlChange(values);
      return;
    }
    await save.mutateAsync(values).catch(() => undefined);
  });

  const busy = isSubmitting || save.isPending;
  // Unsaved profile edits are not dropped silently (R6 E-17): a reload or a closed tab asks first and
  // the foot says so. A save resets the form.
  useLeavePageGuard(isDirty);

  return (
    <>
      <form noValidate onSubmit={onSubmit} aria-label={t("formLabel")}>
        <SettingsSection title={t("sections.profile")}>
          <SettingsPanel>
            <div className="py-1">
              <SettingsField label={t("rows.logo.label")} hint={t("rows.logo.hint")}>
                <OrgLogoUpload
                  name={settings.name}
                  logo={settings.logo}
                  onChange={() => {
                    for (const queryKey of orgKeys) void queryClient.invalidateQueries({ queryKey });
                  }}
                />
              </SettingsField>
              <SettingsField label={t("rows.name.label")} hint={t("rows.name.hint")}>
                <SettingsInput
                  className={cn(settingsControl, settingsControlSize)}
                  autoComplete="off"
                  maxLength={ORG_NAME_MAX_LENGTH}
                  aria-invalid={errors.name ? true : undefined}
                  aria-describedby={errors.name ? ids.name : undefined}
                  {...form.register("name")}
                />
                <FieldError id={ids.name} message={errors.name?.message} />
              </SettingsField>
              <SettingsField label={t("rows.slug.label")} hint={t("rows.slug.hint")}>
                <Controller
                  control={form.control}
                  name="slug"
                  render={({ field }) => (
                    <div
                      className={cn(
                        // The fixed prefix sits on the sunken surface; the editable slug on the input fill.
                        "flex h-[38px] items-center overflow-hidden rounded-sm border bg-input-fill",
                        errors.slug ? "border-destructive" : "border-border-strong",
                      )}
                    >
                      <span className="flex h-full items-center whitespace-nowrap border-r border-border-strong bg-surface-sunken px-3 font-mono text-ui-sm text-text-tertiary">
                        {orgHost()}/
                      </span>
                      <SettingsInput
                        className="h-full min-w-0 flex-1 border-0 bg-transparent px-3 font-mono text-ui-sm text-text-primary outline-none"
                        name={field.name}
                        ref={field.ref}
                        value={field.value}
                        // A draft, so a hyphen can be typed: trimming it on every keystroke made
                        // `acme-` into `acme` before the next letter arrived (#5453). The dash at
                        // the end is trimmed on blur and by the schema on save.
                        onChange={(e) => field.onChange(slugifyDraft(e.target.value))}
                        onBlur={() => {
                          field.onChange(finishSlugDraft(field.value));
                          field.onBlur();
                        }}
                        aria-invalid={errors.slug ? true : undefined}
                        aria-describedby={errors.slug ? ids.slug : undefined}
                        autoComplete="off"
                      />
                    </div>
                  )}
                />
                {errors.slug ? (
                  <FieldError id={ids.slug} message={errors.slug.message} />
                ) : (
                  <span className="font-mono text-ui-2xs text-text-tertiary">
                    {t("slugNote")}
                  </span>
                )}
              </SettingsField>
              <SettingsField
                label={t("rows.description.label")}
                hint={t("rows.description.hint")}
              >
                <SettingsTextarea
                  className={cn(settingsControl, "min-h-[76px] resize-y px-3 py-2.5 leading-normal")}
                  placeholder={t("descriptionPlaceholder")}
                  maxLength={ORG_DESCRIPTION_MAX_LENGTH}
                  aria-invalid={errors.description ? true : undefined}
                  aria-describedby={errors.description ? ids.description : undefined}
                  {...form.register("description")}
                />
                <FieldError id={ids.description} message={errors.description?.message} />
              </SettingsField>
            </div>
            <FormRootError form={form} className="mx-[22px] mb-3" />
            <SettingsCardFoot note={isDirty ? t("unsavedNote") : null}>
              <InlineStatus state={status.state} message={status.message} />
              <Button type="submit" size="sm" pending={busy} disabled={!isDirty}>
                {t("save")}
              </Button>
            </SettingsCardFoot>
          </SettingsPanel>
        </SettingsSection>
      </form>

      {/* A yes/no question with one consequence: links to the old address stop working, because
          nothing redirects from it. It stays up beside the reason when the save fails for anything
          but the URL itself; a URL another organization holds closes it and shows under the field. */}
      <ConfirmAction
        open={urlChange !== null}
        onOpenChange={(next) => {
          if (!next) {
            setUrlChange(null);
            urlRegion.clear();
          }
        }}
        title={t("urlConfirm.title")}
        detail={
          <dl className="m-0 grid w-full gap-1 rounded-md border border-border px-3 py-2.5 text-left">
            <div className="flex items-baseline gap-3">
              <dt className="w-10 shrink-0 text-ui-sm text-text-tertiary">{t("urlConfirm.now")}</dt>
              <dd className="m-0 min-w-0 font-mono text-ui-md text-text-primary [overflow-wrap:anywhere]">
                {orgUrl(settings.slug)}
              </dd>
            </div>
            <div className="flex items-baseline gap-3">
              <dt className="w-10 shrink-0 text-ui-sm text-text-tertiary">{t("urlConfirm.new")}</dt>
              <dd className="m-0 min-w-0 font-mono text-ui-md text-text-primary [overflow-wrap:anywhere]">
                {orgUrl(urlChange?.slug ?? settings.slug)}
              </dd>
            </div>
          </dl>
        }
        description={t("urlConfirm.body")}
        confirmLabel={t("urlConfirm.confirm")}
        pendingLabel={t("urlConfirm.pending")}
        confirmVariant="default"
        severity={{ level: "confirm" }}
        notice={<RegionNotice handle={urlRegion} />}
        run={confirmUrlChange}
      />
    </>
  );
}

/** The Danger zone: Transfer and Delete for the owner, Leave for everyone (Δ8, Δ9, Δ10). */
function DangerZone({
  settings,
  role,
  isOwner,
  orgId,
  organizations,
}: {
  settings: OrgSettings;
  role: string | null;
  isOwner: boolean;
  orgId: string | null;
  organizations: readonly { id: string; slug: string | null }[];
}) {
  const t = useTranslations("settings.general");
  const router = useRouter();

  // Leave: an owner may leave only while another ACTIVE owner remains, so an owner's page reads the
  // org's members (the shared `members.list` universe, prefetched by the route) to know before the
  // click. Anyone else may always leave. An unreadable member list leaves the control enabled for
  // the auth route to rule on; it refuses the last active owner with its own sentence.
  const callerIsOwner = role !== null && toPdpRole(role) === "owner";
  const members = useQuery(
    orpc.members.list.queryOptions({ input: undefined, enabled: callerIsOwner }),
  );
  const leaveRefusal =
    orgId === null
      ? t("leaveUnknownOrg")
      : callerIsOwner && members.isPending
        ? t("leaveChecking")
        : role !== null && members.data && isSoleActiveOwner(role, members.data)
          ? t("leaveSoleOwner")
          : null;
  const leaveChecking = orgId !== null && callerIsOwner && members.isPending;
  // The Transfer row's sentence, which the disabled button points at.
  const transferWhyId = useId();
  // Where to land is decided from the orgs the switcher lists, before the membership is gone.
  const leaveTarget = orgId === null ? "/dashboard" : leaveDestination(organizations, orgId);

  // The delete confirmation is open; the dialog stays mounted and is driven by this.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // What blocks deleting this organization (#6927): read while its confirmation is open, as the
  // short list (Δ10) — name, status and one link each; the description carries the count.
  const blockers = useDeleteBlockers({ kind: "organization" }, confirmingDelete, "organization", {
    compact: true,
  });
  const deleteRegion = useRegionNotice();
  const remove = useActionMutation(deleteOrganization, {
    // The org is gone, so nothing under this address can be read again; `/dashboard` resolves the
    // next org and its own cache. Invalidating here would only refetch into a refusal.
    invalidates: [],
    outcome: { on: "elsewhere", say: () => t("deletedToast") },
    region: deleteRegion,
    onSuccess: () => router.push("/dashboard"),
  });
  const blockedBy = blockers.listed
    ? blockers.environments > 0
      ? {
          description: t("deleteBlocked", { count: blockers.environments }),
          reason: t("deleteBlockedReason", { count: blockers.environments }),
        }
      : {
          description: t("deleteBlockedRunners", { count: blockers.runners }),
          reason: t("deleteBlockedRunnersReason", { count: blockers.runners }),
        }
    : null;

  // The leave confirmation is open; driven the same way as the delete's.
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const leaveRegion = useRegionNotice();
  const leave = useActionMutation(
    ({ organizationId }: { organizationId: string }) =>
      viaAuth(() => authClient.organization.leave({ organizationId })),
    {
      // The membership is gone, so this org's reads would only answer with a refusal; the
      // destination's own server render fills its cache. Nothing here is invalidated.
      invalidates: [],
      outcome: { on: "elsewhere", say: () => t("leftToast", { name: settings.name }) },
      region: leaveRegion,
      onSuccess: () => router.push(leaveTarget),
    },
  );

  // A name with no spaces in it must still wrap inside the card (F014).
  const orgName = <span className="[overflow-wrap:anywhere]">{settings.name}</span>;

  return (
    <>
      <SettingsSection title={t("sections.danger")} className="mb-0">
        <SettingsPanel danger>
          {isOwner ? (
            <SettingsDangerRow
              title={t("danger.transferTitle")}
              description={<span id={transferWhyId}>{t("danger.transferDescription")}</span>}
            >
              {/* Not built yet. It used to be a live button whose click only toasted "coming soon",
                  which reads as a control that works (#4996). The row's own visible sentence says it
                  is not available; the disabled button points at that sentence. Never a hover-only
                  tooltip: a disabled button takes no focus and a touch screen has no hover. */}
              <Button variant="outline" size="sm" disabled aria-describedby={transferWhyId}>
                {t("transfer")}
              </Button>
            </SettingsDangerRow>
          ) : null}
          <SettingsDangerRow
            title={t("danger.leaveTitle")}
            description={
              <>
                {t.rich("danger.leaveDescription", { name: () => orgName })}
                {/* Why Leave is off is written on the row too, not only in the button's tooltip
                    (a touch screen has no hover). Not while the member list is still loading. */}
                {leaveRefusal && !leaveChecking ? (
                  <span className="mt-1 block text-text-secondary">{leaveRefusal}</span>
                ) : null}
              </>
            }
          >
            {leaveRefusal ? (
              <DisabledReason reason={leaveRefusal}>
                <Button variant="destructive" size="sm" aria-label={t("leaveLabel")} disabled>
                  {t("leave")}
                </Button>
              </DisabledReason>
            ) : (
              // Named for what it leaves, as Delete is: the dialog it opens says "Leave <org>?".
              <Button
                variant="destructive"
                size="sm"
                aria-label={t("leaveLabel")}
                pending={leave.isPending}
                onClick={() => setConfirmingLeave(true)}
              >
                {leave.isPending ? t("leaving") : t("leave")}
              </Button>
            )}
          </SettingsDangerRow>
          {isOwner ? (
            <SettingsDangerRow
              title={t("danger.deleteTitle")}
              description={t("danger.deleteDescription")}
            >
              {/* The name says WHAT it deletes, as the dialog it opens does (#4462). */}
              <Button
                variant="destructive"
                size="sm"
                aria-label={t("deleteLabel")}
                pending={remove.isPending}
                onClick={() => setConfirmingDelete(true)}
              >
                {remove.isPending ? t("deleting") : t("delete")}
              </Button>
            </SettingsDangerRow>
          ) : null}
        </SettingsPanel>
      </SettingsSection>

      {/* The console's one confirmation, at the destroy level (CON-SM2). While anything still runs in
          the customer's cloud, it lists those by project with one link each and offers no typed field
          (Δ10); Delete stays off with the count as its reason. Once nothing runs, the typed confirm:
          what goes, and the organization's name. It stays open while the delete runs, and stays up
          beside the reason when the server refuses. */}
      <ConfirmAction
        open={confirmingDelete}
        onOpenChange={(next) => {
          setConfirmingDelete(next);
          if (!next) deleteRegion.clear();
        }}
        title={t("deleteConfirmTitle", { name: settings.name })}
        description={blockedBy?.description ?? t("deleteDescription")}
        confirmLabel={t("deleteLabel")}
        pendingLabel={t("deleting")}
        severity={{
          level: "destroy",
          subject: settings.name,
          consequences: [t("deleteConsequenceRemoved"), t("deleteConsequenceCloud")],
        }}
        gate={blockers.gate}
        blocked={blockers.blocked}
        blockedReason={blockedBy?.reason}
        wide={blockers.listed}
        notice={<RegionNotice handle={deleteRegion} />}
        mutation={remove}
        variables={confirmingDelete ? {} : null}
      />

      {/* A yes/no question: leaving removes the person's own access, not the organization, and
          an admin can invite them back. It stays up beside the reason when the server refuses. */}
      <ConfirmAction
        open={confirmingLeave}
        onOpenChange={(next) => {
          setConfirmingLeave(next);
          if (!next) leaveRegion.clear();
        }}
        title={t("leaveConfirmTitle", { name: settings.name })}
        description={t("leaveRule")}
        confirmLabel={t("leaveLabel")}
        pendingLabel={t("leaving")}
        severity={{ level: "confirm" }}
        notice={<RegionNotice handle={leaveRegion} />}
        mutation={leave}
        variables={confirmingLeave && orgId !== null ? { organizationId: orgId } : null}
      />
    </>
  );
}
