// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package contract is the engine-neutral delivery contract: the one interface every GitOps delivery
// engine sits behind, and the vocabulary everything above it speaks (GP-X-15).
//
// Everything above the adapter — the Deployments tables, the cluster agent's wire protocol
// (delivery/protocol), Activity events, the console, CLI command names and MCP tool names — reads and
// writes the types in this package and nothing else. An engine is reached only through Engine. Adding
// a second engine after beta is a new adapter that passes delivery/conformance: no schema migration,
// no renamed command or tool, no change for a customer on the first engine.
//
// The rules this package keeps, and what enforces each:
//
//   - No engine's types, API groups or vocabulary appear here or above the adapter.
//     scripts/beta-checks/delivery-boundary.mjs fails the build on an engine import, an engine API
//     group, or an engine identifier anywhere in the delivery layer outside an adapter directory.
//   - One delivery unit per service. How an engine models that unit is the adapter's business.
//   - A capability an engine lacks is declared up front in EngineInfo.Capabilities with a reason, and
//     every call that needs it returns an *Error with CodeUnsupported carrying that same reason —
//     never a silent no-op. delivery/conformance asserts both halves.
//   - Every closed vocabulary (sync, health, operation phase, change kind, action, capability) has a
//     Valid method; an adapter maps an engine value it does not recognise to the Unknown member, never
//     passes it through. delivery/conformance rejects any value outside the vocabulary.
//   - Commands are idempotent on Command.ID: executing the same ID twice returns the first receipt and
//     changes nothing (STD-04 D7).
//   - Secret objects are never returned: not as a resource-tree node's data, not in a rendered
//     manifest, not as a live object read. A read of a Secret is refused with CodeForbidden.
//   - Every read is bounded (Limits); a result cut short says so (Truncated).
//
// What the contract deliberately does NOT carry:
//
//   - The normal rollback. It is a revert pull request in the apps repository, opened by the console
//     through the git provider, reviewed by a person and synced by the engine like any other commit.
//     The engine only contributes History, which names the commit to revert to. ActionRollback here is
//     the EMERGENCY path, a person's action that returns the cluster to a history entry before git
//     changes.
//   - Approval. Whether a command may run is decided by the console's approval gate before the command
//     reaches an adapter; the command carries the approval and job ids so the audit trail is whole.
//   - Pod logs. They are a cluster read, not an engine read, and travel on the agent protocol
//     (protocol.OpPodLogs) under its own scope.
package contract
