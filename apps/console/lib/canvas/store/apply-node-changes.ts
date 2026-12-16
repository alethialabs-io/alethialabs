// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// `applyNodeChanges`, ported from @xyflow/react 12.12.1 (src/utils/changes.ts — MIT License,
// Copyright (c) 2019-2025 webkid GmbH; the notice ships in that package's LICENSE). Same algorithm,
// same order of operations, typed for the board.
//
// WHY A COPY (#9475). The board store (`./board.ts`) runs on the canvas route's FIRST paint — the
// preview, the document and the draft are built before the canvas itself loads — and React Flow's
// `applyNodeChanges` was its only runtime import from @xyflow/react. That package is one ES module,
// so the import put all of React Flow and d3 (58 kB of gzip) into the first load of
// `/[org]/[project]/architecture`, ahead of the canvas that `design-project-workbench.tsx` already
// loads on demand. The function is pure and small; React Flow still owns every change it emits.
// `tests/lib/canvas/apply-node-changes.test.ts` holds this copy to the original, change by change.

import type { Node, NodeChange } from "@xyflow/react";

/**
 * Applies React Flow's node changes to a list of nodes, exactly as `applyNodeChanges` from
 * @xyflow/react does: removes and replaces first-class, other changes mutate one shallow copy per
 * node, adds go last (at `index` when given).
 */
export function applyNodeChanges<NodeType extends Node>(changes: NodeChange<NodeType>[], nodes: NodeType[]): NodeType[] {
	const updated: NodeType[] = [];
	const byId = new Map<string, NodeChange<NodeType>[]>();
	const adds: Extract<NodeChange<NodeType>, { type: "add" }>[] = [];
	for (const change of changes) {
		if (change.type === "add") {
			adds.push(change);
			continue;
		}
		if (change.type === "remove" || change.type === "replace") {
			// A remove or a replace makes every other change queued for the node moot.
			byId.set(change.id, [change]);
			continue;
		}
		const queued = byId.get(change.id);
		if (queued) queued.push(change);
		else byId.set(change.id, [change]);
	}
	for (const node of nodes) {
		const queued = byId.get(node.id);
		if (!queued) {
			updated.push(node);
			continue;
		}
		const first = queued[0];
		if (first.type === "remove") continue;
		if (first.type === "replace") {
			updated.push({ ...first.item });
			continue;
		}
		// One shallow copy, so React sees a new object; each change then mutates that copy.
		const copy = { ...node };
		for (const change of queued) applyChange(change, copy);
		updated.push(copy);
	}
	for (const add of adds) {
		if (add.index !== undefined) updated.splice(add.index, 0, { ...add.item });
		else updated.push({ ...add.item });
	}
	return updated;
}

/** Applies one non-structural change to a node copy, in place. */
function applyChange<NodeType extends Node>(change: NodeChange<NodeType>, node: NodeType): void {
	switch (change.type) {
		case "select":
			node.selected = change.selected;
			break;
		case "position":
			if (change.position !== undefined) node.position = change.position;
			if (change.dragging !== undefined) node.dragging = change.dragging;
			break;
		case "dimensions":
			if (change.dimensions !== undefined) {
				node.measured = { ...change.dimensions };
				if (change.setAttributes === true || change.setAttributes === "width") node.width = change.dimensions.width;
				if (change.setAttributes === true || change.setAttributes === "height") node.height = change.dimensions.height;
			}
			if (typeof change.resizing === "boolean") node.resizing = change.resizing;
			break;
		default:
			break;
	}
}
