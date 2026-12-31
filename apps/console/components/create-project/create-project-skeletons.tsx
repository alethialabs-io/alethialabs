// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create screen's loading shape (RUBRIC B2: the skeleton is the final layout).
//   · CreateProjectSkeleton     ↔ the whole route
//   · CreateProjectFormSkeleton ↔ create-project-screen.tsx (the page's Suspense fallback)
// Both are drawn from the screen's own parts — `FieldRow`, the tile grid and tile box
// (`source-options.ts`), the tile copy — so the rows, the columns and the option heights cannot
// drift from the screen. Text the viewer must not read yet is the real text, invisible inside its
// bar, so a bar is as wide as the text and wraps where it wraps.
//
// SYNCHRONOUS ON PURPOSE (B-29): nothing here waits on a read. The screen it stands for opens on
// "Standard", whose rows do not depend on the viewer's git accounts or clouds.

import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import { Skeleton } from "@repo/ui/skeleton";

import { SOURCE_GRID_CLASS, SOURCE_OPTION_CLASS, START_TILES } from "./source-options";

/** The number of clouds the skeleton draws: the release's four. */
const CLOUD_TILES = 4;

/**
 * One labelled row of the create form: the label in a narrow column beside the field from `lg`,
 * above it on anything narrower — at 768 the approved design stacks each label over its field. `htmlFor` makes the label the field's own; a row holding a radio group
 * leaves it out, and the group's legend names it instead.
 */
export function FieldRow({
	label,
	htmlFor,
	children,
}: {
	label: string;
	htmlFor?: string;
	children: ReactNode;
}) {
	return (
		<div className="grid gap-2 lg:grid-cols-[7rem_minmax(0,1fr)] lg:gap-6">
			{htmlFor ? (
				<label htmlFor={htmlFor} className="text-ui-sm text-muted-foreground lg:pt-2">
					{label}
				</label>
			) : (
				<span aria-hidden="true" className="text-ui-sm text-muted-foreground lg:pt-2">
					{label}
				</span>
			)}
			<div className="min-w-0">{children}</div>
		</div>
	);
}

/**
 * The form at rest on "Standard": the starting points in their own grid with their own copy, the
 * four cloud tiles and the account line, the region select, the name field with its slug line, and
 * the footer with a Create-sized placeholder.
 */
export function CreateProjectFormSkeleton() {
	const t = useTranslations("projects.create");
	return (
		<SkeletonRoot className="space-y-6" data-testid="create-project-form-skeleton">
			<FieldRow label={t("fields.startFrom")}>
				<div className={SOURCE_GRID_CLASS} aria-hidden="true">
					{START_TILES.map((option) => (
						<div key={option.value} data-slot="source-option-skeleton" className={SOURCE_OPTION_CLASS}>
							<Skeleton className="mt-1 size-4 shrink-0" />
							<div className="min-w-0">
								<Skeleton className="block text-ui-md leading-6">
									<span className="invisible">{t(`tiles.${option.value}.title`)}</span>
								</Skeleton>
								<Skeleton className="block text-ui-sm">
									<span className="invisible">{t(`tiles.${option.value}.description`)}</span>
								</Skeleton>
							</div>
						</div>
					))}
				</div>
			</FieldRow>
			<FieldRow label={t("fields.cloud")}>
				<div className="space-y-3">
					<div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
						{Array.from({ length: CLOUD_TILES }, (_, i) => (
							<div key={i} className="flex items-center gap-2.5 border border-border bg-card px-3 py-2.5">
								<Skeleton className="size-[18px] shrink-0" />
								<div className="space-y-1">
									<Skeleton className="h-4 w-14" />
									<Skeleton className="h-3 w-20" />
								</div>
							</div>
						))}
					</div>
					<Skeleton className="h-5 w-64 max-w-full" />
				</div>
			</FieldRow>
			<FieldRow label={t("fields.region")}>
				<Skeleton className="h-9 w-full max-w-[280px]" />
			</FieldRow>
			<FieldRow label={t("fields.projectName")}>
				<Skeleton className="h-9 w-full max-w-md" />
				<Skeleton className="mt-2 h-4 w-48" />
			</FieldRow>
			<div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-5">
				<Skeleton className="h-4 w-80 max-w-full" />
				<Skeleton className="h-9 w-36" />
			</div>
		</SkeletonRoot>
	);
}

/** The whole route at rest: the form. */
export function CreateProjectSkeleton() {
	return (
		<SkeletonRoot className="pb-20">
			<CreateProjectFormSkeleton />
		</SkeletonRoot>
	);
}
