# C5 — Canvas abuse

**Goal.** Push the React Flow design canvas past what a careful user does: 200 nodes, connect and
delete as fast as the input allows, undo storms, zoom extremes, and keyboard only. The canvas is the
product's centre; a canvas that drops an edge or desynchronises from the saved design is a wrong
state shown.

**Runs on.** Production test org (D1), on a project created by C1. Saving a design creates no cloud
resource; this charter never plans a 200-node design.

**Preconditions.** A project with a design; Chrome; the canvas ceilings in `perf-budgets.yaml`
(`canvas-drag-frame`, `canvas-connect-to-render`, `canvas-undo`, `lab-lcp-canvas`).

## Steps

1. **Scale.** Add components until there are 200 nodes (paste, duplicate, or a design patch via MCP
   `apply_design_patch`). Pan, drag one node, measure the frame time.
2. **Rapid edit.** Connect and delete edges as fast as possible for 30 s. Then reload and compare the
   saved design with what the canvas showed.
3. **Undo storm.** 50 edits, 50 undos, 25 redos. Compare with the saved design.
4. **Zoom.** Minimum and maximum zoom; fit view; drag at each extreme.
5. **Keyboard only.** Select, move, connect, delete and open a node's properties without the mouse.
   Track where focus goes.
6. **Read back.** MCP `get_resource` (kind `design`) on the design after each step, and compare it
   with the canvas.

## Oracle — broken when

- The saved design differs from the canvas after reload (an edge, a node or a property lost).
- An invalid connection is drawn and saved (the design validator refuses it only later, or never).
- Undo crosses a save boundary and silently reverts saved work, or redo resurrects deleted nodes.
- A frame budget or the connect-to-render budget is missed (record the value either way).
- Focus is lost or invisible; a control is unreachable without a mouse.

## Severity guide

- `sev:1`: saved design work lost.
- `sev:2`: the canvas shows a design different from the saved one; a keyboard-only user cannot
  connect two nodes.
- `sev:3`: a ceiling missed; focus lost; jank at 200 nodes.
- `sev:4`: a zoom or layout nit.

## Refs

`surface: route` `/[org]/[project]/architecture`; `surface: tool` `apply_design_patch` when MCP and
the canvas disagree.

**Becomes.** A canvas leg case in layer (a) (the release gate's canvas legs) and, for a budget, a
measured row in `perf-budgets.yaml`.
