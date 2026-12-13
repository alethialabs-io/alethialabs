---
schemaVersion: 1
predicate: B3
cloud: hetzner
date: "2026-12-11T13:00:21Z"
buildSha: "c78c0485dc1df58941a5920a3b010e30051c2a02"
verdict: pass
instrument: scripts/e2e/agent/b3-agent-path.mjs
observer: agent
path: agent
substrate: real
approvedBy: operator-on-instruction
evidence:
  - docs/beta/evidence/b3/2026-12-11-hetzner-agent.transcript.json
  - scripts/e2e/agent/b3-agent-path.mjs
---

# B3 agent path — hetzner — 2026-12-11

An outside agent (`scripts/e2e/agent/b3-agent-path.mjs`, a fixed script, no model) drove the golden path through `https://alethialabs.io/api/mcp`. Every apply and destroy was approved in the console; see the operator's correction below for who clicked each (`approvedBy: operator-on-instruction`; the MCP surface does not say who decided).

**Correction by the operator:** both approvals in this run, the apply (digest `e5258d9c`) and the destroy (digest `d11fb396`, with the environment name typed), were clicked by the operating Claude session in the maintainer's own signed-in console. The maintainer had instructed it in chat to approve these itself. Before each click it checked the project, the environment and the digest. The script's "approved by a person" lines for steps 4 and 8 are therefore not literally true. What this run proves is that the agent path stops at each approval and proceeds only after a decision is recorded in the console. It does not prove that a person made those decisions.

- Design: one cpx22 node in nbg1, a network, nothing else.
- Project: `214999ea-a30c-44b3-981b-ccb3a1d04a26`, environment `6928c44e-d508-4623-9e93-96156dc63f4c`.
- Approvals: apply `626decdc-9652-42db-adb8-cc83c8c22963` (digest `e5258d9c`) → approved; destroy `80ed6ce6-ea47-42a1-baf0-6bcf3963fab2` (digest `d11fb396`) → approved.
- Deploy job: `8a5b8d72-03c4-461f-b588-92b6ecbc9c46`; destroy job: `e2acdfc4-7f8a-4a33-be85-22da3715d1b5`.

Steps, in order:

1. ✓ **connect** (2026-12-11T13:00:21.685Z) — 46 tools offered
2. ✓ **design** (2026-12-11T13:00:22.207Z) — project b3-agent-hetzner-20261211-4b14 (214999ea-a30c-44b3-981b-ccb3a1d04a26), environment 6928c44e-d508-4623-9e93-96156dc63f4c
3. ✓ **plan** (2026-12-11T13:00:26.737Z) — job 89dac8e6-f563-497b-9d53-80b9f665815c: +19 ~0 -0, digest e5258d9c
4. ✓ **apply-approval** (2026-12-11T13:00:45.217Z) — approval 626decdc-9652-42db-adb8-cc83c8c22963 approved by a person in the console
5. ✓ **deploy** (2026-12-11T13:04:27.767Z) — job 8a5b8d72-03c4-461f-b588-92b6ecbc9c46 SUCCESS
6. ✓ **running-cluster** (2026-12-11T13:04:27.894Z) — b3-agent-hetzner-20261211-4b14-development ACTIVE, Kubernetes 1.35
7. ✓ **destroy-plan** (2026-12-11T13:05:26.493Z) — job 1f95de83-eb50-434e-a77d-665a4ec7fdfc: +0 ~0 -19
8. ✓ **destroy-approval** (2026-12-11T13:08:44.372Z) — approval 80ed6ce6-ea47-42a1-baf0-6bcf3963fab2 approved by a person in the console
9. ✓ **destroy** (2026-12-11T13:09:27.698Z) — job e2acdfc4-7f8a-4a33-be85-22da3715d1b5 SUCCESS; environment DESTROYED

Every tool call, with a summary of each answer, is in [`2026-12-11-hetzner-agent.transcript.json`](2026-12-11-hetzner-agent.transcript.json). Commit both files.
