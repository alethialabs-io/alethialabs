// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6843 (RUBRIC B2, B-29): the `/~/new` skeleton is the one screen's shape, drawn from the screen's
// own parts, and the route's `loading.tsx` draws it without waiting on any read.

import { render, screen, within } from "@testing-library/react";
import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import { EN_MESSAGES } from "@/i18n/messages";

const { CreateProjectFormSkeleton } = await import("@/components/create-project/create-project-skeletons");
const { START_TILES } = await import("@/components/create-project/source-options");
const { default: NewProjectLoading } = await import("@/app/(private)/[org]/~/new/loading");

/** The tiles' English copy, as the screen renders it. */
const t = createTranslator({ locale: "en", messages: EN_MESSAGES, namespace: "projects.create.tiles" });

describe("CreateProjectFormSkeleton", () => {
	it("draws one box per tile the screen offers, with each tile's own copy, in order", () => {
		const { container } = render(<CreateProjectFormSkeleton />);
		const boxes = [...container.querySelectorAll('[data-slot="source-option-skeleton"]')];
		expect(boxes.map((box) => box.textContent)).toEqual(
			START_TILES.map((option) => `${t(`${option.value}.title`)}${t(`${option.value}.description`)}`),
		);
	});

	it("labels the same rows the form has", () => {
		render(<CreateProjectFormSkeleton />);
		const root = screen.getByTestId("create-project-form-skeleton");
		for (const label of ["Start from", "Cloud account", "Region", "Project name"]) {
			expect(within(root).getByText(label)).toBeInTheDocument();
		}
		expect(root).toHaveAttribute("aria-busy", "true");
	});
});

describe("the route's loading.tsx", () => {
	it("is synchronous: it returns the skeleton, not a promise", () => {
		const element = NewProjectLoading();
		expect(element).not.toBeInstanceOf(Promise);
		const { container } = render(element);
		expect(container.querySelectorAll('[data-slot="source-option-skeleton"]')).toHaveLength(START_TILES.length);
	});
});
