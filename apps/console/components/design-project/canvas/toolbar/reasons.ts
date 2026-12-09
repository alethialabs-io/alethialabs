"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Why a board tool cannot be used right now (#6832). One sentence per reason, written once (in the
// `design.reasons` catalogue), so the toolbar, the add picker, the context menu, the controls bar
// and the command palette cannot give two answers to the same question.

import { useTranslations } from "next-intl";

/** Every reason a board tool is off, in the interface language. */
export interface ToolReasons {
	/** Nothing can be added while a bring-your-own IaC module governs the environment. */
	readonly governed: string;
	/** The same reason at the length of a picker row; the picker shows the full sentence once, above. */
	readonly governedRow: string;
	/** The Connect tool is off when the selection is not exactly one service. */
	readonly connectNeedsService: string;
	/** Undo is off. */
	readonly nothingToUndo: string;
	/** Redo is off. */
	readonly nothingToRedo: string;
	/** Every "Fit view" entry point is off on a board that draws nothing. */
	readonly nothingToFit: string;
	/** Tidy layout is off on a board that draws nothing. */
	readonly nothingToTidy: string;
	/** Run is off when the page has no environment to run a job on. */
	readonly noEnvironment: string;
	/** A kind the project's cloud cannot back is listed but cannot be added. */
	readonly notOnCloud: (cloudName: string) => string;
}

/** The board's tool reasons, translated. */
export function useToolReasons(): ToolReasons {
	const t = useTranslations("design.reasons");
	return {
		governed: t("governed"),
		governedRow: t("governedRow"),
		connectNeedsService: t("connectNeedsService"),
		nothingToUndo: t("nothingToUndo"),
		nothingToRedo: t("nothingToRedo"),
		nothingToFit: t("nothingToFit"),
		nothingToTidy: t("nothingToTidy"),
		noEnvironment: t("noEnvironment"),
		notOnCloud: (cloudName) => t("notOnCloud", { cloud: cloudName }),
	};
}
