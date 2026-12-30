// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create-project page wizard (components/create-project/create-project.wizard.ts) run through
// the engine, against a URL held in React state, for the case #8249 names: a URL with no `?step=`,
// reached on arrival or by browser Back, shows the wizard's first step and needs no correction.
//
// It lives here, not under tests/components/create-project/, because what it checks is the
// engine's reading of the URL for this definition, not the screen around it.

import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type CreateProjectOutput,
	type CreateProjectValues,
	createProjectWizard,
} from "@/components/create-project/create-project.wizard";
import { applyParamPatch } from "@/lib/query/view-url-params";
import { clearAllWizardDrafts, writeDraft } from "@/lib/wizard/draft";
import type { WizardLocation } from "@/lib/wizard/types";
import { useWizardEngine } from "@/lib/wizard/use-wizard";

const NOW = 1_800_000_000_000;
const VIEWER = "user-1";
const SCOPE = "acme";

/** Values the create-project screen could start with. */
const DEFAULTS: CreateProjectValues = {
	source: "standard",
	name: "shop",
	provider: "aws",
	identityId: "",
	region: "eu-west-1",
	repos: [],
	attemptId: "0f8fad5b-d9cb-469f-a165-70867728950e",
	description: "",
	proposalId: "",
};

/** The engine running the create-project wizard over a query string held in state. */
function useCreateProject(initialSearch: string, writes: string[]) {
	const [search, setSearch] = useState(initialSearch);
	const location: WizardLocation = {
		read: (name) => new URLSearchParams(search).get(name),
		push: (patch) => {
			writes.push(`push ${JSON.stringify(patch)}`);
			setSearch((current) => applyParamPatch(current, patch));
		},
		replace: (patch) => {
			writes.push(`replace ${JSON.stringify(patch)}`);
			setSearch((current) => applyParamPatch(current, patch));
		},
		leave: (path) => {
			writes.push(`leave ${path}`);
		},
	};
	const wizard = useWizardEngine<CreateProjectValues, CreateProjectOutput>(
		createProjectWizard,
		{ defaultValues: DEFAULTS, scope: SCOPE, onSubmit: () => undefined },
		{ location, viewerId: VIEWER, now: () => NOW },
	);
	return { wizard, search, travel: setSearch };
}

/** Mounts the wizard on `search` and waits until it is ready. */
async function mount(search: string) {
	const writes: string[] = [];
	const view = renderHook(() => useCreateProject(search, writes));
	await waitFor(() => expect(view.result.current.wizard.ready).toBe(true));
	return { view, writes };
}

beforeEach(() => {
	window.sessionStorage.clear();
	clearAllWizardDrafts();
});

describe("create-project with no step in the URL", () => {
	it("shows the first step on arrival and leaves the URL alone", async () => {
		const { view, writes } = await mount("");
		expect(view.result.current.wizard.current.id).toBe("project");
		expect(view.result.current.wizard.stepNumber).toBe(1);
		expect(writes).toEqual([]);
	});

	it("shows the first step when only the scan's return param is present", async () => {
		const { view, writes } = await mount("scan=job-1");
		expect(view.result.current.wizard.current.id).toBe("project");
		expect(view.result.current.search).toBe("scan=job-1");
		expect(writes).toEqual([]);
	});

	it("shows the first step after Back from an entry that named it", async () => {
		const { view, writes } = await mount("step=project");
		act(() => view.result.current.travel(""));
		expect(view.result.current.wizard.current.id).toBe("project");
		expect(writes).toEqual([]);
	});

	it("restores a draft on the step-less URL without adding a history entry", async () => {
		const draft = createProjectWizard.draft;
		if (draft === null) throw new Error("create-project keeps a draft");
		writeDraft({ id: createProjectWizard.id, viewerId: VIEWER, scope: SCOPE }, draft, DEFAULTS, "project", NOW);
		const { view, writes } = await mount("");
		expect(view.result.current.wizard.restored).toBe(true);
		expect(view.result.current.wizard.current.id).toBe("project");
		expect(writes.filter((write) => write.startsWith("push"))).toEqual([]);
	});
});
