// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The org General page in loading form (#6352, RUBRIC B2), box for box against the form in
// `org-general.tsx`. It is rendered by the route's `loading.tsx` (a server component) and by the
// page's own pending branch, so there is no "use client" here.
//
// It is built from the form's own primitives (`SettingsColumns`, `SettingsSection`, `SettingsPanel`,
// `SettingsField`, `SettingsCardFoot`, `SettingsDangerRow`) with the form's own copy
// (the `settings.general` messages), so its rows take the form's responsive geometry by construction: stacked
// below the panel's 32rem container step, a 200px label column beside the control from it (#6135).
// A side-by-side row's height is set by whichever column is taller: the label column, where a hint
// wraps at 200px to two or three lines, or the control column, which can be under 200px wide in a
// narrow panel; a stacked row's is the two added up. The earlier skeleton drew every row as a one-line label beside one
// 38px bar: its Organization profile panel came out about 100px short of the form's 515px, and its
// Danger zone, 131px, was scored against the profile panel the form had grown into (0.182 against
// the 0.02 budget, release-gate run 40822681524).
//
// The controls are bars at the real control's fixed height (`h-[38px]` inputs, the 64px textarea,
// the 56px avatar, `h-8` buttons). The fixed note under the slug control is the real
// text, because it wraps.

import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { useTranslations } from "next-intl";
import { DEFAULT_EXCEPTION_CAP_HOURS } from "@/lib/evidence/exception-policy";
import {
	SettingsCardFoot,
	SettingsColumns,
	SettingsDangerRow,
	SettingsField,
	SettingsPanel,
	SettingsSection,
} from "@/components/settings/settings-ui";

/** A fixed note under a control, typeset as the form's (`font-mono text-ui-2xs`). */
function ControlNote({ children }: { children: string }) {
	return <span className="font-mono text-ui-2xs text-text-tertiary">{children}</span>;
}

/** A bar in one line box of `className`'s rung, as tall as one line of the text it stands for. */
function LineSkeleton({ className, bar }: { className: string; bar: string }) {
	return (
		<div className={cn("flex h-[1lh] items-center", className)}>
			<Skeleton className={cn("h-3", bar)} />
		</div>
	);
}

/**
 * The org General page while its read is pending: Organization profile (five rows) with its Save
 * band, the one-row Verification exceptions card with its own Save band, then the three-row Danger
 * zone, which is the page's final layout. No title above it.
 */
export function OrgGeneralSkeleton() {
	const t = useTranslations("settings.general");
	return (
		<div data-slot="org-general-skeleton" aria-hidden>
			<SettingsColumns>
				<SettingsSection title={t("sections.profile")}>
					<SettingsPanel>
						<div className="py-1">
							<SettingsField label={t("rows.logo.label")} hint={t("rows.logo.hint")}>
								{/* `OrgLogoUpload`: the 56px avatar beside its Upload button. */}
								<div className="flex items-center gap-4">
									<Skeleton className="size-14 shrink-0 rounded-lg" />
									<Skeleton className="h-8 w-28" />
								</div>
							</SettingsField>
							<SettingsField label={t("rows.name.label")} hint={t("rows.name.hint")}>
								<Skeleton className="h-[38px] rounded-sm" />
							</SettingsField>
							<SettingsField label={t("rows.slug.label")} hint={t("rows.slug.hint")}>
								<Skeleton className="h-[38px] rounded-sm" />
								<ControlNote>{t("slugNote")}</ControlNote>
							</SettingsField>
							<SettingsField
								label={t("rows.description.label")}
								hint={t("rows.description.hint")}
							>
								{/* The textarea's `min-h-16`: two rows of text and its padding fall under it. */}
								<Skeleton className="h-16 rounded-sm" />
							</SettingsField>
							<SettingsField label={t("rows.address.label")} hint={t("rows.address.hint")}>
								<LineSkeleton className="font-mono text-ui-xs" bar="w-3/4" />
							</SettingsField>
						</div>
						<SettingsCardFoot note={t("saveNote")}>
							<Skeleton className="h-8 w-28" />
						</SettingsCardFoot>
					</SettingsPanel>
				</SettingsSection>
			</SettingsColumns>

			{/* `ExceptionLimitSection`: the limit's segmented control (three presets and Custom) and its Save
			    band. The note is the default's, which is what an organization that never set one reads; a
			    changed limit's note is the same one line. */}
			<SettingsSection title={t("exceptionLimit.title")}>
				<SettingsPanel>
					<div className="py-1">
						<SettingsField label={t("exceptionLimit.label")} hint={t("exceptionLimit.hint")}>
							<Skeleton className="h-8 w-72 max-w-full rounded-md" />
						</SettingsField>
					</div>
					<SettingsCardFoot
						note={t("exceptionLimit.defaultNote", {
							limit: t("exceptionLimit.days", { count: DEFAULT_EXCEPTION_CAP_HOURS / 24 }),
						})}
					>
						<Skeleton className="h-8 w-16" />
					</SettingsCardFoot>
				</SettingsPanel>
			</SettingsSection>

			<SettingsSection title={t("sections.danger")} className="mb-0">
				<SettingsPanel danger>
					<SettingsDangerRow
						title={t("danger.transferTitle")}
						description={t("danger.transferDescription")}
					>
						<Skeleton className="h-8 w-20" />
					</SettingsDangerRow>
					<SettingsDangerRow
						title={t("danger.leaveTitle")}
						description={t("danger.leaveDescription")}
					>
						<Skeleton className="h-8 w-20" />
					</SettingsDangerRow>
					<SettingsDangerRow
						title={t("danger.deleteTitle")}
						description={t.rich("danger.deleteDescription", {
							// The org's name, which the form writes here: one word's width, inline.
							name: () => <Skeleton className="inline-block h-3 w-20 align-middle" />,
						})}
					>
						<Skeleton className="h-8 w-20" />
					</SettingsDangerRow>
				</SettingsPanel>
			</SettingsSection>
		</div>
	);
}
