<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Managed Civo Kubernetes

**Status: unproven.** No apply of this template has run against a real Civo account. The catalog
keeps `civo` hidden (`packages/core/catalog/catalog.json`), so no picker offers it, until a floor
proof passes.

One Civo Kubernetes cluster (k3s, Cilium) per environment, on its own Civo network behind an
explicit firewall, with optional Object Store buckets and an optional Civo DNS domain. The runner
copies this template, writes a `.tfvars.json` from `civoProvider.ProviderTfvars`
(`packages/core/cloud/civo_provider.go`), and runs `tofu init` → `plan` → `apply` against the
console's HTTP state backend.

## Why managed Civo Kubernetes, not Talos on instances

Civo runs the Kubernetes control plane for free and bills only the nodes
([pricing](https://www.civo.com/pricing)), and the managed service covers what the product needs
underneath ArgoCD: node pools, a private network, a cloud-controller-manager that turns a Service of
type LoadBalancer into a Civo load balancer
([civo-cloud-controller-manager](https://github.com/civo/civo-cloud-controller-manager)), and a
default `civo-volume` StorageClass
([volumes](https://www.civo.com/docs/kubernetes/config/kubernetes-volumes)). Running Talos on plain
instances, as the Hetzner template does, would mean building and owning all of that ourselves.

- `cluster_type = "k3s"`: Civo documents Talos support on the managed service as being deprecated
  ([create a cluster](https://www.civo.com/docs/kubernetes/create-a-cluster)).
- `cni = "cilium"`: the same page documents Flannel, the default, as being deprecated.
- `applications = "-traefik2-nodeport,-metrics-server"`: Civo's default apps are removed because the
  platform installs its own ingress and metrics-server through ArgoCD.

## Credentials

The `civo/civo` provider reads the API key from `CIVO_TOKEN`, which the runner exports from the
connected cloud account for the duration of the job
(`apps/runner/internal/agent/token_cloud_credentials.go`). The template declares no token variable:
the provider's own `token` argument is deprecated because it lands in state.

A Civo API key is account-wide. Civo documents no scoped keys and no OIDC federation
([API keys](https://www.civo.com/docs/account/api-keys)), so the isolation boundary is the Civo
account (or an account in a Civo organization) the key belongs to. Regenerating the key in the Civo
dashboard revokes it at once.

## Kubeconfig

`write_kubeconfig` stays `false`, so no admin kubeconfig is written into state. The runner reads a
fresh kubeconfig from the Civo API (`GET /v2/kubernetes/clusters/{id}?region=<region>`) with the same
`CIVO_TOKEN` when it configures cluster access.

## Teardown

Civo documents that volumes created inside the cluster are **not** deleted with the cluster and stay
billed ([delete a cluster](https://www.civo.com/docs/kubernetes/delete-a-cluster)). Whether the load
balancers the cloud-controller-manager created are removed with the cluster is not documented. Until
a real teardown proves it, delete LoadBalancer Services and PersistentVolumeClaims before destroying,
and sweep for leftover volumes and load balancers by cluster afterwards.

## Not here yet

- Managed databases, cache, queues, registry and secrets: no kind is wired to Civo yet.
- Extra node pools, node labels and taints (the node-pool contract, #5533).
- A cluster-version gate: `kubernetes_version` takes a Civo version label (for example
  `1.30.5-k3s1`); empty lets Civo pick its current default.
