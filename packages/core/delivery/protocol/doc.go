// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package protocol is the cluster agent's wire protocol, engine-neutral (GP-X-15).
//
// One small agent runs in every cluster Alethia manages. It only ever dials out: it opens one
// long-lived stream to the console, authenticated with its projected ServiceAccount token, and
// everything below travels on that stream as JSON Envelopes. Nothing in the cluster is exposed and
// nothing dials in.
//
// The session:
//
//  1. The agent sends Hello: its protocol version, its own version, the engine it serves
//     (contract.EngineInfo, every capability stated) and the Scopes it asks for.
//  2. The console answers with Welcome (the Scopes it grants, never more than asked and never more
//     than the policy allows) or Refused (a stable code and a sentence). Admit is that decision.
//  3. The agent streams Delta messages from its engine's watch; the console acks a cursor so a
//     reconnect resumes after it.
//  4. The console sends Request messages (on-demand reads, commands); the agent answers each with one
//     or more Response messages carrying the request's ID. Dispatcher is the agent-side handler.
//
// Scopes are explicit and closed (R-29): the agent reads only Alethia-managed namespaces (workloads,
// pods, events, pod logs, metrics, delivery units) plus node and version facts cluster-wide; it never
// reads a Secret and never holds cluster-admin. There is no Scope that names Secrets and no wildcard,
// so an agent asking for either is refused at the handshake, and a request for a Secret object is
// refused by Dispatcher even if the engine would answer it. The agent's Kubernetes RBAC is rendered from
// the same scopes (RBACRules), so the handshake and the cluster grant the same thing.
package protocol
