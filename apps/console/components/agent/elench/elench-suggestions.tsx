// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	BellRing,
	Boxes,
	Cable,
	Calculator,
	Cpu,
	Database,
	DollarSign,
	GitBranch,
	Layers,
	type LucideIcon,
	MemoryStick,
	PlugZap,
	Radar,
	Rocket,
	ScrollText,
	ShieldCheck,
	Gauge,
} from "lucide-react";
import { useTranslations } from "next-intl";

export interface ElenchSuggestion {
	icon: LucideIcon;
	title: string;
	sub: string;
	/** The prompt sent when the suggestion is picked. */
	prompt: string;
}

/** One landing chip: its icon, and the key of its title, subtitle and prompt under `agent.suggestions.<scope>`. */
interface SuggestionEntry<Id extends string> {
	id: Id;
	icon: LucideIcon;
}

/**
 * Org modal landing chips — control-plane-wide questions (read-only, safe). Nine
 * entries so the landing carousel fills three pages of three cards.
 */
const ORG_SUGGESTIONS = [
	{ id: "connectors", icon: PlugZap },
	{ id: "clusters", icon: Boxes },
	{ id: "jobs", icon: ScrollText },
	{ id: "spend", icon: DollarSign },
	{ id: "drift", icon: Radar },
	{ id: "runners", icon: Cpu },
	{ id: "usage", icon: Gauge },
	{ id: "deploys", icon: Rocket },
	{ id: "alerts", icon: BellRing },
] as const satisfies readonly SuggestionEntry<string>[];

/**
 * Project panel suggestions — the build-&-operate loop for one project. Nine
 * entries so the landing carousel fills three pages of three cards.
 */
const PROJECT_SUGGESTIONS = [
	{ id: "scanRepo", icon: GitBranch },
	{ id: "addDatabase", icon: Database },
	{ id: "planVerify", icon: ShieldCheck },
	{ id: "clusters", icon: Boxes },
	{ id: "deploy", icon: Rocket },
	{ id: "addCache", icon: MemoryStick },
	{ id: "estimate", icon: Calculator },
	{ id: "environments", icon: Layers },
	{ id: "connections", icon: Cable },
] as const satisfies readonly SuggestionEntry<string>[];

/**
 * The landing chips for the org modal or a project panel, in the interface language. The prompt is
 * translated too: it is sent as the person's own message, so it is in the language they read.
 */
export function useElenchSuggestions(scope: "org" | "project"): ElenchSuggestion[] {
	const t = useTranslations("agent.suggestions");
	if (scope === "org") {
		return ORG_SUGGESTIONS.map(({ id, icon }) => ({
			icon,
			title: t(`org.${id}.title`),
			sub: t(`org.${id}.sub`),
			prompt: t(`org.${id}.prompt`),
		}));
	}
	return PROJECT_SUGGESTIONS.map(({ id, icon }) => ({
		icon,
		title: t(`project.${id}.title`),
		sub: t(`project.${id}.sub`),
		prompt: t(`project.${id}.prompt`),
	}));
}
