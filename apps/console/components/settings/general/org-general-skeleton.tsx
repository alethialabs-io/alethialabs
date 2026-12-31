// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The org General page in loading form (#6352, RUBRIC B2; settings General freeze Δ1, 2026-12-31),
// box for box against the page in `org-general.tsx`. It is rendered by the route's `loading.tsx` (a
// server component) and by the page's own pending branch, so there is no "use client" here.
//
// It is the page's own shape: one column, the same primitives (`SettingsSection`, `SettingsPanel`,
// `SettingsField`, `SettingsCardFoot`, `SettingsDangerRow`) over the same copy, so headings, labels and
// hints are TEXT and a row is exactly as tall as the hint that sets its height. Bars stand only where
// values go, at the real control's fixed height (`h-[38px]` inputs, the 76px textarea, the 56px
// avatar, `h-8` buttons). The fixed note under the URL control is the real text, because it wraps.
// The feet carry no note: the page's feet are empty until something changes (Δ2).

import { Skeleton } from "@repo/ui/skeleton";
import { useTranslations } from "next-intl";
import { DEFAULT_EXCEPTION_CAP_HOURS } from "@/lib/evidence/exception-policy";
import {
	SettingsCardFoot,
	SettingsDangerRow,
	SettingsField,
	SettingsPanel,
	SettingsSection,
} from "@/components/settings/settings-ui";

/** A fixed note under a control, typeset as the form's (`font-mono text-ui-2xs`). */
function ControlNote({ children }: { children: string }) {
	return <span className="font-mono text-ui-2xs text-text-tertiary">{children}</span>;
}

/**
 * The org General page while its read is pending: Organization profile (four rows) with its Save
 * band, the one-row Verification exceptions card with its own Save band, then the three-row Danger
 * zone, which is the owner's final layout. No title above it.
 */
export function OrgGeneralSkeleton() {
	const t = useTranslations("settings.general");
	return (
		<div data-slot="org-general-skeleton" aria-hidden>
			<SettingsSection title={t("sections.profile")}>
				<SettingsPanel>
					<div className="py-1">
						<SettingsField label={t("rows.logo.label")} hint={t("rows.logo.hint")}>
							{/* `OrgLogoUpload`: the 56px avatar beside its Upload button. */}
							<div className="flex items-center gap-4">
								<Skeleton className="size-14 shrink-0 rounded-full" />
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
							{/* The textarea's `min-h-[76px]`. */}
							<Skeleton className="h-[76px] rounded-sm" />
						</SettingsField>
					</div>
					<SettingsCardFoot>
						<Skeleton className="h-8 w-28" />
					</SettingsCardFoot>
				</SettingsPanel>
			</SettingsSection>

			{/* `ExceptionLimitSection`: the limit's segmented control (five presets and Custom) and its
			    Save band. The hint names the default, as the loaded section's does. */}
			<SettingsSection title={t("exceptionLimit.title")}>
				<SettingsPanel>
					<div className="py-1">
						<SettingsField
							label={t("exceptionLimit.label")}
							hint={t("exceptionLimit.hint", {
								limit: t("exceptionLimit.days", { count: DEFAULT_EXCEPTION_CAP_HOURS / 24 }),
							})}
						>
							<Skeleton className="h-8 w-[420px] max-w-full rounded-md" />
						</SettingsField>
					</div>
					<SettingsCardFoot>
						<Skeleton className="h-8 w-28" />
					</SettingsCardFoot>
				</SettingsPanel>
			</SettingsSection>

			<SettingsSection title={t("sections.danger")} className="mb-0">
				<SettingsPanel danger>
					<SettingsDangerRow
						title={t("danger.transferTitle")}
						description={t("danger.transferDescription")}
					>
						<Skeleton className="h-8 w-24" />
					</SettingsDangerRow>
					<SettingsDangerRow
						title={t("danger.leaveTitle")}
						description={t.rich("danger.leaveDescription", {
							// The org's name, which the page writes here: one word's width, inline.
							name: () => <Skeleton className="inline-block h-3 w-20 align-middle" />,
						})}
					>
						<Skeleton className="h-8 w-20" />
					</SettingsDangerRow>
					<SettingsDangerRow
						title={t("danger.deleteTitle")}
						description={t("danger.deleteDescription")}
					>
						<Skeleton className="h-8 w-20" />
					</SettingsDangerRow>
				</SettingsPanel>
			</SettingsSection>
		</div>
	);
}
