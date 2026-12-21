# Hosted runner: job network separation and per-job egress allowlist

Status: step 1 ships with this file; step 2 is built behind `ALETHIA_SANDBOX_EGRESS=per-job` (#9702) and is off until the rollout below.

## Where this starts

A hosted runner (any runner whose operator is not exactly `self`) runs every job in its own container
(`apps/runner/internal/agent/sandbox_select.go`). The job container shares the runner container's network
namespace (`ALETHIA_SANDBOX_NETWORK=host`), so whatever the runner can reach, a job can reach.

## Step 1 (shipped): no internal service is on the job's network

- The hosted runner is on its own Docker network, `runner-jobs`, which no other container joins
  (`deploy/prod/docker-compose.prod.yml`). Docker isolates bridge networks from each other, so neither
  the runner nor a job can open a connection to the console, Postgres, the object store, OpenFGA or
  Redis.
- The runner reaches the console by its public address, as a runner in a customer's cloud does.
- No internal service publishes a host port in production (#9699), because a published port answers on
  the bridge gateway that `runner-jobs` can reach.
- The deploy keeps every container off the cloud metadata address (a `DOCKER-USER` rule, re-applied after
  every Docker start).
- Before a new runner replaces the running one, the deploy runs `runner sandbox-canary --must-not-reach
  <every other service>`. The canary starts one job container through the real sandbox path and fails
  if any of those addresses, or the metadata address, accepts a connection from inside it.

What step 1 does not do: a job can still open a connection to any public address. That is the
exfiltration surface step 2 closes, and it is why untrusted work (bring-your-own IaC) still requires the
egress allowlist (`ALETHIA_SANDBOX_EGRESS_ENFORCED`) and is refused on a runner that has only step 1.

## Step 2 (design): a per-job egress allowlist owned by the runner

### Requirements

1. A job can reach only what its own work needs: the package and provider registries, the Git hosts of
   its repositories, its cloud's API endpoints, the console, and **its own cluster's API endpoints** —
   which for Hetzner (Talos) and GKE are bare IP addresses, not names, and are known only per environment.
2. Nothing else, including any public address, is reachable, and the limit holds even for a process in
   the job that ignores proxy settings.
3. One job's allowlist never applies to another job's container, including on a runner with several
   worker slots.
4. A destination is checked after name resolution, so a name that resolves to a private or link-local
   address is refused (DNS rebinding).

### Design

- **The job container has no network of its own.** It runs with `--network none`. Its only path out is a
  Unix socket the runner bind-mounts into the job's workdir. Inside the container, the stage process
  (the re-executed runner binary) listens on `127.0.0.1:3128` and forwards each connection over that
  socket; the stage sets `HTTP_PROXY`/`HTTPS_PROXY` to it. A process that ignores those settings has no
  route at all, which meets requirement 2 without any host firewall rule.
- **The runner is the proxy, one listener per job.** The parent runner accepts on the job's socket and
  serves HTTP `CONNECT` (and plain HTTP for the registries that use it). Because each job has its own
  socket, the policy is per job by construction (requirement 3) and needs no proxy authentication.
- **The policy is computed by the runner, before the stage starts, from what the job is:**
  - fixed domains: registries and release hosts (the list `apps/console/lib/fleet/hcloud.ts` keeps today,
    moved to Go so the runner owns it);
  - the job's cloud's API domains (per provider, as today);
  - the console's public host;
  - the hosts of the job's repositories (module, charts, apps destination), from its config;
  - **the job's cluster endpoints**, from the environment's outputs, which the runner already reads in
    process before a deploy, drift or destroy (`provisioner.ReadStateOutputs`): the Talos and
    Kubernetes API addresses for Hetzner, the cluster endpoint for GKE. They are added as exact
    `IP:port` pairs. For a first deploy, where the cluster does not exist yet, the stage reports each
    new endpoint to the runner over the same socket (a small control message) once OpenTofu has created
    it, and the runner admits it only if it appears in the job's own state (read through the state
    proxy with the job's token). A job therefore never widens its own allowlist with an address it
    merely names.
- **Every destination is resolved and checked by the runner**: the resolved address must be public
  (not RFC 1918, loopback, link-local, CGNAT, unique-local or the metadata address), and the connection
  is made to the address that was checked, never re-resolved (requirement 4).
- **Logging**: every refused destination is written to the job's log with the reason, so a missing
  allowlist entry is diagnosable from the job, not from a packet capture.

### Rollout

1. Build the proxy and the in-container forwarder behind `ALETHIA_SANDBOX_EGRESS=per-job`; the canary
   gains a check that a direct connection to a public address fails from inside the job container.
2. Run the end-to-end legs below with the `e2e-nightly` dispatch input `sandbox_egress=true` (never a
   variable): the T2 runner then runs every job in a container of the image the run builds, behind the
   per-job proxy. A leg passes when the run is green and each `egress: refused` line in its job logs is
   explained.

   | Leg | Dispatch | Proves |
   |---|---|---|
   | 1 | `provider=hetzner` | bare-IP Talos endpoints, admitted from the job's own state, including ones the first deploy creates |
   | 2 | `provider=gcp` | GKE's bare-IP endpoint and the Google API domains |
   | 3 | `provider=aws` | EKS by name, STS and ECR |
   | 4 | `provider=azure` | AKS and Entra endpoints |
   | 5 | `provider=hetzner`, `dimension=addons` | chart registries, OCI and Helm, through the chart pull guard and the proxy |
   | 6 | `provider=hetzner`, `dimension=byo-iac` | an untrusted stage: Git through the proxy, no address endpoints |
   | 7 | `provider=hetzner`, `dimension=gitops` | the apps repository and a bring-your-own chart |
   | 8 | `provider=hetzner`, `dimension=day2` | drift with the cluster inspection inside the stage, and the probe |

   Legs 1 and 2 first: they are the two that reach a cluster by address. Alibaba waits for its credits.
3. Turn it on for the hosted runner: `ALETHIA_SANDBOX_EGRESS: per-job` on the runner in
   `deploy/prod/docker-compose.prod.yml`. The deploy's canary checks, before the switch, that a job
   container has no direct route, and the running runner keeps serving if it does not pass. Bring-your-own
   IaC is then admitted on the hosted runner, because per-job egress is egress enforcement.

Known limits of per-job mode: a repository given as an ssh remote is refused (use its https URL), and a
tool that ignores proxy settings has no route at all, which shows as a connection error in the job log.

### Alternatives considered

- **A shared domain-allowlist proxy on the runner's network** (the managed fleet's design in
  `apps/console/lib/fleet/hcloud.ts`). It cannot express per-environment IP endpoints without a
  config reload per job, it applies one job's allowlist to every concurrent job, and it relies on
  processes honouring proxy settings unless a host firewall also blocks direct egress.
- **Allowing any public IP on the Kubernetes and Talos ports.** Simple, and it keeps bare-IP clusters
  working, but it is an open path to any host listening on those ports.
- **A microVM per job** (Firecracker with a vsock proxy). The strongest boundary, and the same egress
  design applies unchanged; it is a larger change to the runtime and is not needed for this step.
