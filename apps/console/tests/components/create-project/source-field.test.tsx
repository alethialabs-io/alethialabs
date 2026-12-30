// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Start from": the tiles and, under Template, its choices. The form keeps one value, `source`, and
// the tile is derived from it, so a template choice survives a trip to another tile and back.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FormProvider, useForm, useWatch } from "react-hook-form";
import { describe, expect, it } from "vitest";
import type { CreateProjectValues, CreateSource } from "@/components/create-project/create-project.wizard";
import { SourceField } from "@/components/create-project/source-field";
import { defaultSource, templateChoices, tileOf } from "@/components/create-project/source-options";

/** The field inside a form opened on `source`, with the form's current `source` printed beside it. */
function Harness({ source, flags }: { source: CreateSource; flags: { byoHelmEnabled: boolean; byoIacEnabled: boolean } }) {
	const form = useForm<CreateProjectValues>({
		defaultValues: { source, name: "x", provider: "aws", identityId: "", region: "", repos: [], description: "", proposalId: "" },
	});
	return (
		<FormProvider {...form}>
			<SourceField templates={templateChoices(flags)} />
			<CurrentSource />
		</FormProvider>
	);
}

/** The form's current `source`, printed so a test can read it. */
function CurrentSource() {
	const source = useWatch<CreateProjectValues, "source">({ name: "source" });
	return <output data-testid="source">{source}</output>;
}

const NO_FLAGS = { byoHelmEnabled: false, byoIacEnabled: false };

describe("SourceField", () => {
	it("draws the tiles in order and checks the one the source belongs to", () => {
		render(<Harness source="import" flags={NO_FLAGS} />);
		const tiles = screen.getAllByRole("radio").map((r) => r.getAttribute("aria-label"));
		expect(tiles).toEqual(["Repository", "Describe it", "Template", "Blank"]);
		expect(screen.getByRole("radio", { name: "Repository" })).toBeChecked();
		// No template choices outside the Template tile.
		expect(screen.queryByRole("radio", { name: "Standard" })).toBeNull();
	});

	it("shows the template choices and the chosen one's line under Template", () => {
		render(<Harness source="ai" flags={NO_FLAGS} />);
		expect(screen.getByRole("radio", { name: "Template" })).toBeChecked();
		expect(screen.getByRole("radio", { name: "AI workloads (CPU)" })).toBeChecked();
		expect(screen.getByText("The same cluster, then a CPU-only RAG starter. No GPU is provisioned.")).toBeInTheDocument();
		expect(screen.queryByRole("radio", { name: "Your Helm chart" })).toBeNull();
	});

	it("offers the bring-your-own choices only behind their flags", () => {
		render(<Harness source="standard" flags={{ byoHelmEnabled: true, byoIacEnabled: true }} />);
		expect(screen.getByRole("radio", { name: "Your Helm chart" })).toBeInTheDocument();
		expect(screen.getByRole("radio", { name: "Your OpenTofu module" })).toBeInTheDocument();
	});

	it("keeps the last template choice across a trip to another tile", async () => {
		const user = userEvent.setup();
		render(<Harness source="standard" flags={NO_FLAGS} />);
		await user.click(screen.getByRole("radio", { name: "Cluster only" }));
		expect(screen.getByTestId("source")).toHaveTextContent("custom");
		await user.click(screen.getByRole("radio", { name: "Blank" }));
		expect(screen.getByTestId("source")).toHaveTextContent("blank");
		await user.click(screen.getByRole("radio", { name: "Template" }));
		expect(screen.getByTestId("source")).toHaveTextContent("custom");
		await user.click(screen.getByRole("radio", { name: "Repository" }));
		expect(screen.getByTestId("source")).toHaveTextContent("import");
		await user.click(screen.getByRole("radio", { name: "Describe it" }));
		expect(screen.getByTestId("source")).toHaveTextContent("describe");
		expect(screen.queryByRole("radio", { name: "Standard" })).toBeNull();
		await user.click(screen.getByRole("radio", { name: "Template" }));
		expect(screen.getByTestId("source")).toHaveTextContent("custom");
	});
});

describe("tileOf", () => {
	it("maps every starting point to its tile", () => {
		expect(tileOf("import")).toBe("repo");
		expect(tileOf("describe")).toBe("describe");
		expect(tileOf("blank")).toBe("blank");
		for (const s of ["standard", "ai", "custom", "byo-helm", "byo-iac"] as const) expect(tileOf(s)).toBe("template");
	});
});

describe("defaultSource", () => {
	it("opens on a linked scan, then the requested start, then a repository when the GitHub app is installed", () => {
		expect(defaultSource({ linkScans: 1, requested: "blank", githubApp: false })).toBe("import");
		expect(defaultSource({ linkScans: 0, requested: "blank", githubApp: true })).toBe("blank");
		expect(defaultSource({ linkScans: 0, requested: null, githubApp: true })).toBe("import");
		expect(defaultSource({ linkScans: 0, requested: null, githubApp: false })).toBe("standard");
	});
});
