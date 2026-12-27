<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Managed Civo Kubernetes

**Status: the template applies, converges and destroys on a real Civo account** (floor proof of
2026-12-27, below). The catalog still keeps `civo` hidden (`packages/core/catalog/catalog.json`), so
no picker offers it: the proof covers this template, not the product's end-to-end run on Civo.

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
- `applications` is not set: a cluster created without it gets neither Traefik nor metrics-server,
  which the platform installs itself through ArgoCD. The removal string
  `-traefik2-nodeport,-metrics-server` left a metrics-server running (floor proof, below).
- The network is a /22 to /28 outside 10.0.0.0/8 (default `192.168.0.0/22`). See the floor proof.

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
billed ([delete a cluster](https://www.civo.com/docs/kubernetes/delete-a-cluster)). The floor proof
measured both halves:

- A load balancer the cloud-controller-manager created for a `Service` of type `LoadBalancer` **was**
  deleted with the cluster.
- A `civo-volume` PersistentVolume **was not**. It stayed `available`, and it holds the network:
  `tofu destroy` retried the network delete (`DatabaseNetworkInUseByVolumes`) for five minutes,
  until the volume was deleted by hand. With a volume left behind, a destroy fails at the
  network's 30-minute default timeout.

The runner handles this case. During a civo destroy it deletes each of the cluster's volumes as soon
as the volume detaches, so the provider's own retry of the network delete then succeeds
(`packages/core/provisioner/destroy_civo_volumes.go`). A volume counts as the cluster's when one of
these holds:
- Civo reported it attached to the cluster before the destroy started.
- It sits on a network that the state manages, which means this template created that network.

It never touches a volume on an attached network that was not the cluster's. Any volume still
present afterwards is named in the job log as still billing.

The `civo` provider 1.5.0 has two more known problems:
- It drops a network from state when its list call fails without a response
  (`resourceNetworkRead`). One proof destroy left the network behind that way.
- It can fail an apply after the cluster is built. After creating the cluster it re-applies the
  pool labels and then checks them, and that check can time out ("failed to verify labels/taints
  applied … TimeoutError: problem connecting to the API"). It happened once in six applies. The
  labels were on the node, but the failed apply wrote no outputs, so the teardown reads its scope
  from the state rather than from the outputs.

## Floor proof, 2026-12-27

Run by hand with OpenTofu 1.13.13 and the locked `civo/civo` 1.5.0, against the Alethia Civo
account in FRA1, with a local backend in a scratch directory (no state was kept). Variables as
`civoProvider.ProviderTfvars` writes them, with one `g4s.kube.medium` node (2 vCPU, 4 GB) and
classification labels set.

| Step | Result |
|---|---|
| `tofu plan` | 3 to add: network, firewall, cluster |
| `tofu apply` | done in 2–3.5 min (cluster create 1m52s–3m15s); Kubernetes `1.36.7-k3s1` |
| kubeconfig | read from `GET /v2/kubernetes/clusters/{id}?region=FRA1`, the call `ConfigureKubeconfig` makes |
| Kubernetes API | answers; the node is `Ready` and stays `Ready`, with `cluster`, `project-id`, `environment-id` and the classification labels on it |
| System pods | Cilium, Civo CCM, Civo CSI and CoreDNS running; no Traefik, no metrics-server |
| `Service` type `LoadBalancer` | got a public address through the template's firewall and served HTTP |
| PVC on `civo-volume` | bound and mounted |
| Second `tofu plan` | no changes |
| `tofu destroy` | 3 destroyed in about 25 s with no volumes left; see Teardown for the volume case |
| Afterwards | the Civo API lists no cluster, network, firewall, volume, load balancer, object store or instance the proof created, in any region |

What the proof changed in this template:

1. **Network size.** The template created a `/16` by default. The Civo API refuses a network
   wider than `/22` or narrower than `/28` (`invalid_v4_cidr_provided`), so the first apply failed.
   The default is now a `/22`, and `network_cidr` validates the size.
2. **Network range.** With `10.0.0.0/22`, the node turned `Ready` once and then went `NotReady`
   for good, with any firewall and after a reboot. Control clusters isolated the cause: the same
   cluster on `192.168.8.0/22` stayed `Ready`. Civo's Cilium allocates pod addresses from
   `10.0.0.0/8` (`cluster-pool-ipv4-cidr` in `cilium-config`), so a node network there collides
   with the pod range. The default is now `192.168.0.0/22`. `network_cidr` refuses `10.0.0.0/8`,
   and `civoProvider.ValidateConfig` refuses it before the plan. The console's column default
   `10.0.0.0/16`, which the project did not choose, becomes `192.168.0.0/22`; a range wider than
   `/22` elsewhere is narrowed to its first `/22`.
3. **`applications`.** Removed (see above).
4. **`tags`.** The Civo API accepts cluster tags on create and on update, and returns none, so the
   attribute showed as a change on every plan. Removed; the sweep handles are node labels.

Not covered: the runner's own job (state proxy, `ConfigureKubeconfig` in Go, ArgoCD) on Civo. That
is the e2e-nightly leg, which needs the account's key as a CI secret and its gate variable set.

## Not here yet

- Managed databases, cache, queues, registry and secrets: no kind is wired to Civo yet.
- Extra node pools, node labels and taints (the node-pool contract, #5533).
- A cluster-version gate: `kubernetes_version` takes a Civo version label (for example
  `1.30.5-k3s1`); empty lets Civo pick its current default.
