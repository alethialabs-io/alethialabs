// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create screen's starting points, as data: what the radio group and its skeleton both draw.
// Not a client module, so the route's server-rendered skeleton can read it.

import { GitBranch, Layers, Sparkles, Square } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import type { CreateSource } from "./create-project.wizard";

/** The four ways to start, as the tiles show them. A template is one tile with its own choices. */
export type StartTile = "repo" | "describe" | "template" | "blank";

/** One tile, as the screen lists it. Its title and description are `projects.create.tiles.<value>`. */
export interface TileOption {
	readonly value: StartTile;
	readonly icon: LucideIcon;
}

/** The tiles, in order. */
export const START_TILES: readonly TileOption[] = [
	{ value: "repo", icon: GitBranch },
	{ value: "describe", icon: Sparkles },
	{ value: "template", icon: Layers },
	{ value: "blank", icon: Square },
];

/** The starting points that are a template, in the order their choices are listed. */
export type TemplateSource = Exclude<CreateSource, "import" | "describe" | "blank">;

/** The tile a starting point belongs to. */
export function tileOf(source: CreateSource): StartTile {
	if (source === "import") return "repo";
	if (source === "describe") return "describe";
	if (source === "blank") return "blank";
	return "template";
}

/**
 * The template choices: the three that create the same cluster, then the two bring-your-own ones
 * behind their server flags. Each choice's label and one-line description are
 * `projects.create.templates.<value>`.
 */
export function templateChoices(flags: {
	readonly byoHelmEnabled: boolean;
	readonly byoIacEnabled: boolean;
}): { cluster: TemplateSource[]; own: TemplateSource[] } {
	const own: TemplateSource[] = [];
	if (flags.byoHelmEnabled) own.push("byo-helm");
	if (flags.byoIacEnabled) own.push("byo-iac");
	return { cluster: ["standard", "ai", "custom"], own };
}

/**
 * The starting point the form opens on: a scan a link handed it, else the one a link asked for, else
 * a repository when the GitHub app is installed for the organization (its repositories are what the
 * Repository tile lists), else the Standard template. A restored draft replaces this.
 */
export function defaultSource(input: {
	linkScans: number;
	requested: CreateSource | null;
	githubApp: boolean;
}): CreateSource {
	if (input.linkScans > 0) return "import";
	if (input.requested) return input.requested;
	return input.githubApp ? "import" : "standard";
}

/** The grid the tiles sit in; shared with the skeleton so both have the same columns. */
export const SOURCE_GRID_CLASS = "grid gap-2 sm:grid-cols-2 lg:grid-cols-4";

/** One tile's box; shared with the skeleton so both are the same height. */
export const SOURCE_OPTION_CLASS = "flex min-h-[4.5rem] items-start gap-3 border border-border bg-card p-3";
