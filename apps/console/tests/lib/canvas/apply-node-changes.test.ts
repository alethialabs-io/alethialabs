// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { applyNodeChanges as original, type Node, type NodeChange } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { applyNodeChanges } from "@/lib/canvas/store/apply-node-changes";

// The board's copy of React Flow's `applyNodeChanges` (#9475) must stay the same function: every case
// below runs both and compares, so an upgrade of @xyflow/react that changes the original fails here.

/** A fresh list of nodes, so neither implementation sees the other's mutations. */
function nodes(): Node[] {
	return [
		{ id: "a", position: { x: 0, y: 0 }, data: {} },
		{ id: "b", position: { x: 10, y: 10 }, data: {}, selected: true },
		{ id: "c", position: { x: 20, y: 20 }, data: {} },
	];
}

const CASES: Array<[string, NodeChange<Node>[]]> = [
	["no changes", []],
	["select and deselect", [{ id: "a", type: "select", selected: true }, { id: "b", type: "select", selected: false }]],
	["a drag frame, then its end", [{ id: "a", type: "position", position: { x: 5, y: 6 }, dragging: true }, { id: "a", type: "position", dragging: false }]],
	["a position change without a position", [{ id: "c", type: "position" }]],
	["a measurement", [{ id: "b", type: "dimensions", dimensions: { width: 248, height: 132 } }]],
	["a measurement that sets width and height", [{ id: "b", type: "dimensions", dimensions: { width: 1, height: 2 }, setAttributes: true }]],
	["a measurement that sets only the width", [{ id: "b", type: "dimensions", dimensions: { width: 3, height: 4 }, setAttributes: "width" }]],
	["a resize flag alone", [{ id: "c", type: "dimensions", resizing: true }]],
	["a remove wins over queued changes", [{ id: "a", type: "select", selected: true }, { id: "a", type: "remove" }, { id: "a", type: "position", position: { x: 9, y: 9 } }]],
	["a replace", [{ id: "b", type: "replace", item: { id: "b", position: { x: 99, y: 99 }, data: { replaced: true } } }]],
	["adds, appended and at an index", [
		{ type: "add", item: { id: "d", position: { x: 1, y: 1 }, data: {} } },
		{ type: "add", index: 0, item: { id: "e", position: { x: 2, y: 2 }, data: {} } },
	]],
	["a change for a node that is not there", [{ id: "zz", type: "select", selected: true }]],
];

describe("applyNodeChanges (the board's copy)", () => {
	for (const [name, changes] of CASES) {
		it(`matches @xyflow/react: ${name}`, () => {
			expect(applyNodeChanges(changes, nodes())).toEqual(original(changes, nodes()));
		});
	}

	it("returns the untouched node objects as they were, and new objects for changed ones", () => {
		const list = nodes();
		const out = applyNodeChanges([{ id: "a", type: "select", selected: true }], list);
		expect(out[0]).not.toBe(list[0]);
		expect(out[1]).toBe(list[1]);
		expect(list[0].selected).toBeUndefined();
	});
});
