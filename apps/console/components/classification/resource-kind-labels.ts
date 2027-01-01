"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The classifiable resource kinds in words, in the interface language: a kind's name ("Environment",
// for the drill-down's rows and the editor's kind picker) and a count of it ("4 environments", for the
// "In use" sentence and the delete confirmations). A kind the catalogue does not know — a newer server
// answering an older page — reads as "other resource", never as its raw enum slug.

import { useTranslations } from "next-intl";
import type { ResourceKind } from "@/lib/db/schema/enums";

/** Every classifiable kind, in the order the editor offers them. One entry per `resourceKind` value. */
export const RESOURCE_KINDS: Readonly<Record<ResourceKind, true>> = {
	project: true,
	project_environment: true,
	project_cluster: true,
	cloud_kubernetes_cluster: true,
	runner: true,
	runner_usage_session: true,
	cloud_identity: true,
	connector_credential: true,
	alert_rule: true,
	alert_channel: true,
	alert_delivery: true,
	member: true,
	role: true,
	support_case: true,
};

/** Whether `kind` is one of the classifiable kinds. */
export function isResourceKind(kind: string): kind is ResourceKind {
	return Object.hasOwn(RESOURCE_KINDS, kind);
}

/** The kinds as a list, in the editor's order. */
export function resourceKindList(): ResourceKind[] {
	return Object.keys(RESOURCE_KINDS).filter(isResourceKind);
}

/** How the page says a kind: its name, and a count of it. */
export interface KindWords {
	/** "Environment" — a row's label. */
	name: (kind: string) => string;
	/** "4 environments" — a count inside a sentence. */
	count: (kind: string, count: number) => string;
	/** "4 environments, 3 projects" — per-kind counts as one phrase, in the order given. */
	list: (rows: readonly { resource_kind: string; count: number }[]) => string;
}

/** The kind words in the interface language. */
export function useKindWords(): KindWords {
	const t = useTranslations("classification");
	const name = (kind: string) => (isResourceKind(kind) ? t(`kindName.${kind}`) : t("kindName.other"));
	const count = (kind: string, n: number) =>
		isResourceKind(kind) ? t(`kindCount.${kind}`, { count: n }) : t("kindCount.other", { count: n });
	return { name, count, list: (rows) => rows.map((r) => count(r.resource_kind, r.count)).join(", ") };
}
