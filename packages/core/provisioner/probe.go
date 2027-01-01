// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/k8s"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/upgrade/readback"
)

// defaultProbeTimeout bounds a single cluster-alive check. A dead apiserver must
// resolve to reachable=false quickly rather than hang the job.
const defaultProbeTimeout = 30 * time.Second

// ProbeDetail is the honest, structured, NON-SECRET detail of a cluster-alive probe.
// It mirrors the console's `ProbeDetail` jsonb (apps/console/types/jsonb.types.ts),
// stored on environment_probes.detail. Every field is optional: a probe records only
// what it could observe (an unreachable cluster fills Error and little else; a reachable
// one fills the health fields). It NEVER holds a secret — no kubeconfig, token, or cert.
type ProbeDetail struct {
	// Endpoint is the cluster API-server endpoint the probe dialed (host:port or URL).
	// Non-secret: it is the public control-plane address, not credential material.
	Endpoint string `json:"endpoint,omitempty"`
	// Method is how liveness was checked, e.g. "apiserver-readyz".
	Method string `json:"method,omitempty"`
	// StatusCode is the HTTP status the API-server health endpoint returned, when it answered.
	StatusCode int `json:"statusCode,omitempty"`
	// ServerVersion is the Kubernetes server version reported by a reachable API server.
	ServerVersion string `json:"serverVersion,omitempty"`
	// NodeCount / ReadyNodeCount are the nodes the probe saw (best-effort; omitted when
	// it did not list nodes, e.g. the API server was unreachable).
	NodeCount      int `json:"nodeCount,omitempty"`
	ReadyNodeCount int `json:"readyNodeCount,omitempty"`
	// ControlPlaneNodeCount / ReadyControlPlaneNodeCount are the control-plane nodes among them
	// (node-role.kubernetes.io/control-plane) and how many are Ready (#10725: "2 of 3 healthy").
	// Pointers, because 0 Ready is an answer and must not be dropped; nil when the node list could
	// not be read.
	ControlPlaneNodeCount      *int `json:"controlPlaneNodeCount,omitempty"`
	ReadyControlPlaneNodeCount *int `json:"readyControlPlaneNodeCount,omitempty"`
	// LatencyMs is the round-trip latency of the liveness check, in milliseconds.
	LatencyMs int64 `json:"latencyMs,omitempty"`
	// Error is the failure reason when unreachable (dial error / TLS / timeout) — a
	// message, never a secret.
	Error string `json:"error,omitempty"`
	// Gone is true when the failure POSITIVELY shows the cluster no longer exists (#6736) — the
	// cloud answered "not found", or the cluster's own cloud-managed API hostname no longer
	// resolves — as opposed to "did not answer". See clusterGone for the exact markers.
	Gone bool `json:"gone,omitempty"`
	// VersionReadback is the Kubernetes version the cloud reports the cluster RUNS (#10669): the
	// control plane, the node pools that differ, the end of support and drift against the applied
	// version. A read that failed is recorded as state "not_read" with its reason, never omitted
	// silently and never guessed. Nil only when no read was attempted (the cluster is gone). It
	// carries versions, dates, pool names and messages: no token, kubeconfig or credential.
	VersionReadback *readback.Result `json:"versionReadback,omitempty"`
}

// goneMarkers are the cloud API answers that say the cluster (or what holds it) does not exist.
// Exact provider error codes, not a loose "not found": a missing kubeconfig output, a 404 on some
// other path or a transient error must stay "unreachable".
var goneMarkers = []string{
	"ResourceGroupNotFound",     // azure: the resource group holding the AKS cluster is gone
	"ResourceNotFound",          // azure ResourceNotFound, aws ResourceNotFoundException
	"No cluster found for name", // aws eks update-kubeconfig / describe-cluster
}

// managedAPIHostSuffixes are API-server hostnames the cloud creates and deletes WITH the cluster.
// NXDOMAIN on one of them means the cluster's DNS record is gone, i.e. the cluster is. An IP
// endpoint (GKE) or a customer-managed name never qualifies — the probe cannot tell those apart
// from a resolver problem.
var managedAPIHostSuffixes = []string{".azmk8s.io", ".eks.amazonaws.com"}

// clusterGone reports whether a probe failure positively shows the cluster is gone: a cloud
// not-found answer, or "no such host" for a cloud-managed API hostname. Everything else is merely
// unreachable.
func clusterGone(reason, endpoint string) bool {
	for _, m := range goneMarkers {
		if strings.Contains(reason, m) {
			return true
		}
	}
	if !strings.Contains(reason, "no such host") {
		return false
	}
	host := strings.ToLower(endpoint)
	if i := strings.Index(host, "://"); i >= 0 {
		host = host[i+3:]
	}
	if i := strings.IndexAny(host, ":/"); i >= 0 {
		host = host[:i]
	}
	for _, suffix := range managedAPIHostSuffixes {
		if strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}

// ProbeResult is the honest outcome of a cluster-alive probe. An UNREACHABLE cluster is a
// SUCCESSFUL probe with Reachable=false (the honest "it's down" signal) — NOT a job failure.
// It carries no secret and is safe for the runner to post to environment_probes.
type ProbeResult struct {
	// Reachable is true when the cluster API server answered the liveness probe.
	Reachable bool `json:"reachable"`
	// Message is a short human-readable summary for the console badge (esp. WHY unreachable).
	// Never a secret.
	Message string `json:"message,omitempty"`
	// Detail is the structured, non-secret probe detail (mirrors environment_probes.detail).
	Detail ProbeDetail `json:"detail"`
}

// ReadStateOutputsParams configures an in-process read of an environment's OpenTofu
// outputs from the console's http state proxy.
type ReadStateOutputsParams struct {
	// IacVersion is ignored since IAC-P2d: the project's stored `iac_version` is not an engine
	// input (docs/design/iac-engine-selection.md §10 O1). It stays so existing callers compile.
	IacVersion string
	// IacEngine is ignored: the outputs are read from the state document directly, with no engine.
	// It stays so existing callers compile.
	IacEngine *types.EngineSelection
	// StateBackend reads project tofu state from the console's per-job http proxy
	// (the same backend RunDeployV2 writes / RunDriftDetection reads). Required.
	StateBackend *cloud.HTTPBackendConfig
	Stdout       io.Writer
	Stderr       io.Writer
}

// ReadStateOutputs reads an environment's OpenTofu outputs from the console http state proxy
// WITHOUT running OpenTofu at all: it GETs the state document the http backend would read and
// decodes its root-module outputs (cloud.HTTPBackendConfig.ReadOutputs). No plan, no module, no
// template, no provider, no process — outputs are plain JSON in the state. It used to stand up a
// backend-only workspace and run `tofu output -json`, which meant downloading an engine and
// starting a process with the runner's environment to parse a JSON document.
//
// SECURITY: the outputs can be sensitive (the kubeconfig and talosconfig outputs). They are
// returned to the caller ONLY: nothing is written to disk and nothing is logged — the one line this
// writes to stdout is a fixed progress note. Callers MUST NOT persist them.
func ReadStateOutputs(ctx context.Context, params ReadStateOutputsParams) (map[string]interface{}, error) {
	if params.StateBackend == nil {
		return nil, fmt.Errorf("StateBackend config is required for state access")
	}
	stdout := params.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	fmt.Fprintln(stdout, "Reading environment outputs from the state proxy (in-process, not persisted)...")
	outputs, err := params.StateBackend.ReadOutputs(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to read tofu outputs from state: %w", err)
	}
	return outputs, nil
}

// ProbeParams configures a cluster-alive (PROBE_CLUSTER) run.
type ProbeParams struct {
	// ProjectConfig identifies the environment being probed. Required.
	ProjectConfig *types.ProjectConfig
	// Provider is the cloud slug (aws/gcp/azure/hetzner/alibaba). Required.
	Provider string
	// IacVersion is ignored since IAC-P2d (see ReadStateOutputsParams.IacVersion); the engine is
	// resolved from ProjectConfig.IacEngine.
	IacVersion string
	// StateBackend reads the environment's tofu outputs (incl. the kubeconfig for alibaba
	// and the talosconfig for hetzner) from the console http proxy. Required.
	StateBackend *cloud.HTTPBackendConfig
	// TalosMint mints a fresh admin kubeconfig from the state's `talosconfig` output on hetzner. The
	// stored `kubeconfig` output is one certificate from the last apply; once it expires every probe
	// would report a healthy cluster unreachable and fire the outage alert (#5330). Runner-injected
	// (MintTalosKubeconfig, with its SSRF guard). Nil off the runner: a hetzner state carrying a
	// talosconfig is then reported unreachable with the wiring error, never probed with the old cert.
	TalosMint TalosconfigMinter
	// VersionReadback carries the per-cloud keyless clients the version read-back uses (an EKS
	// client on aws, an ARM token source on azure, a GCP token source on gcp). Runner-injected from
	// the credentials it already activated for this job. On hetzner the probe fills Kubectl itself
	// with the bounded kubectl it already uses. A missing client makes the read "not_read" with the
	// reason; it never fails the probe.
	VersionReadback readback.Clients
	// Timeout bounds the reachability check (defaults to defaultProbeTimeout).
	Timeout time.Duration
	Stdout  io.Writer
	Stderr  io.Writer
}

// RunProbe answers "is the customer's cluster actually reachable RIGHT NOW?" — the live
// half of day-2, alongside drift. It reads the environment's tofu outputs in-process from
// the state proxy (ReadStateOutputs), acquires the cluster kubeconfig via the provider
// (alibaba reads the sensitive `kubeconfig` output; hetzner mints one now from the
// `talosconfig` output; aws/gcp/azure synthesize an exec-plugin kubeconfig from the cluster name), then does a bounded liveness dial of the
// API server (`/readyz`), enriching a reachable result with server version + node readiness.
//
// FAIL-CLOSED-TO-HONEST-DOWN: a cluster that cannot be reached — no kubeconfig output, a
// kubeconfig-configuration failure, or an API server that does not answer — is a SUCCESSFUL
// probe with Reachable=false, NEVER a returned error. A returned error is reserved for the
// probe being UNABLE TO RUN (nil params, or the state proxy itself being unreadable) — an
// operational failure distinct from an honest "the cluster is down".
//
// The kubeconfig is read only in-process and written only to the provider's private,
// per-worker 0600 kubeconfig file (the same path the deploy path uses); it is NEVER placed
// in ProbeResult, logged, or persisted. Cloud creds are assumed already activated by the
// caller (the runner), mirroring InspectCluster.
func RunProbe(ctx context.Context, params ProbeParams) (*ProbeResult, error) {
	vc := params.ProjectConfig
	if vc == nil {
		return nil, fmt.Errorf("ProjectConfig is required for RunProbe")
	}
	if params.StateBackend == nil {
		return nil, fmt.Errorf("StateBackend config is required for state access")
	}
	stdout := params.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := params.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	timeout := params.Timeout
	if timeout <= 0 {
		timeout = defaultProbeTimeout
	}

	provider, err := cloud.NewCloudProvider(params.Provider)
	if err != nil {
		// An unknown/unsupported provider is a config error the probe cannot run against.
		return nil, fmt.Errorf("probe cannot run: %w", err)
	}

	// 1. Read the environment's outputs from the state proxy, in-process only.
	outputs, err := ReadStateOutputs(ctx, ReadStateOutputsParams{
		IacEngine:    params.ProjectConfig.IacEngine,
		StateBackend: params.StateBackend,
		Stdout:       stdout,
		Stderr:       stderr,
	})
	if err != nil {
		// The state proxy itself is unreadable — the probe could not RUN. This is an
		// operational error, not an honest "cluster down".
		return nil, fmt.Errorf("probe could not read environment state: %w", err)
	}

	return probeFromOutputs(ctx, params, provider, outputs, timeout, stdout, stderr), nil
}

// probeFromOutputs is RunProbe after the state is read: acquire kube access from the outputs, then
// dial the API server. Split out so the kubeconfig decision can be tested without tofu or a state
// proxy. It never returns an error — every failure from here on is an honest Reachable=false.
func probeFromOutputs(ctx context.Context, params ProbeParams, provider cloud.CloudProvider, outputs map[string]interface{}, timeout time.Duration, stdout, stderr io.Writer) *ProbeResult {
	vc := params.ProjectConfig
	// The API-server endpoint is a non-secret detail we can report even when unreachable.
	endpoint := cloud.ExtractClusterEndpoint(outputs)

	// 2. Acquire kubeconfig via the provider. Merge a synthesized cluster-name entry so
	//    aws/gcp/azure (which build an exec-plugin kubeconfig from the name) still work when
	//    that output is absent — mirrors InspectCluster. A configuration failure here means
	//    we have no way to reach the cluster: honest Reachable=false, NOT a job error.
	merged := map[string]interface{}{}
	for k, v := range outputs {
		merged[k] = v
	}
	if _, ok := merged[clusterNameOutputKey(params.Provider)]; !ok && vc.Cluster.ClusterName != "" {
		merged[clusterNameOutputKey(params.Provider)] = vc.Cluster.ClusterName
	}
	// On hetzner the kubeconfig is minted now from the talosconfig, never the stored certificate.
	if err := configureFreshKubeconfig(ctx, provider, vc, params.Provider, params.TalosMint, merged, stdout); err != nil {
		// Sanitize: ConfigureKubeconfig errors describe the missing/invalid output, and a mint
		// error names the talos endpoint — not secret material — but scrub to a short message and
		// never echo the outputs.
		reason := sanitizeProbeError(err.Error())
		fmt.Fprintf(stderr, "Probe: cluster unreachable (kubeconfig unavailable): %s\n", reason)
		if clusterGone(reason, endpoint) {
			// The cluster is gone: there is no version to read, so none is attempted.
			return &ProbeResult{
				Reachable: false,
				Message:   "cluster not found: the cloud reports it deleted",
				Detail:    ProbeDetail{Endpoint: endpoint, Method: probeMethod, Error: reason, Gone: true},
			}
		}
		// The cloud API may still answer even though no kubeconfig could be built, so the
		// read-back is still attempted, without cluster API access.
		wait := startVersionReadback(ctx, params, merged, false, timeout)
		rb := wait()
		logVersionReadback(stdout, rb)
		return &ProbeResult{
			Reachable: false,
			Message:   "cluster unreachable: kubeconfig unavailable",
			Detail:    ProbeDetail{Endpoint: endpoint, Method: probeMethod, Error: reason, VersionReadback: rb},
		}
	}

	// 3. The version read-back runs BESIDE the liveness dial, not after it, so a version read from
	//    the cloud API is recorded even when the API server does not answer, and the read adds no
	//    time while the dial is slower than it.
	wait := startVersionReadback(ctx, params, merged, true, timeout)

	// 4. Bounded liveness dial of the API server.
	res := probeAPIServer(ctx, timeout, endpoint, stdout, stderr)
	res.Detail.VersionReadback = wait()
	logVersionReadback(stdout, res.Detail.VersionReadback)
	return res
}

// versionReadbackTimeout bounds the version read-back inside a probe (a variable only so a test can
// shorten it; nothing else assigns it). The read has its own 45 s
// bound (readback.Read); a probe must not wait that long for a best-effort field, so it is cut
// shorter here. Because the read runs beside the liveness dial, a probe whose dial takes longer
// than this pays nothing for it, and the worst case added to any probe is this bound.
var versionReadbackTimeout = 20 * time.Second

// readVersion is the read-back itself; a variable only so tests can drive a slow or panicking read.
var readVersion = readback.Read

// startVersionReadback starts the version read-back in the background and returns a function that
// waits for it, for at most versionReadbackTimeout from the start. It never returns an error and
// never returns nil: a read that is late or panics becomes a not_read Result with the reason.
// kubeReady says the probe configured a kubeconfig; only then may the read use kubectl (hetzner).
func startVersionReadback(ctx context.Context, params ProbeParams, merged map[string]interface{}, kubeReady bool, timeout time.Duration) func() *readback.Result {
	clients := params.VersionReadback
	if kubeReady && clients.Kubectl == nil {
		clients.Kubectl = func(kctx context.Context, args ...string) (string, error) {
			return runKubectlBounded(kctx, timeout, args...)
		}
	}
	if !kubeReady {
		clients.Kubectl = nil
	}
	target := readback.TargetFromConfig(params.Provider, params.ProjectConfig, merged)
	rctx, cancel := context.WithTimeout(ctx, versionReadbackTimeout)
	done := make(chan readback.Result, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				done <- versionNotRead(target, "the version read-back failed unexpectedly")
			}
		}()
		done <- readVersion(rctx, target, clients)
	}()
	return func() *readback.Result {
		defer cancel()
		var r readback.Result
		select {
		case r = <-done:
		case <-rctx.Done():
			// Prefer a result that arrived at the same instant; otherwise stop waiting. The read
			// goroutine sees the cancelled context and ends on its own; its result is dropped.
			select {
			case r = <-done:
			default:
				r = versionNotRead(target, fmt.Sprintf("the version read-back did not finish within %s", versionReadbackTimeout))
			}
		}
		return &r
	}
}

// versionNotRead is a not_read Result for a read the probe itself had to give up on.
func versionNotRead(t readback.Target, reason string) readback.Result {
	return readback.Result{
		State:     readback.StateNotRead,
		Provider:  t.Provider,
		ReadAt:    time.Now().UTC().Format(time.RFC3339),
		Designed:  t.Designed,
		NodePools: []readback.NodePool{},
		Drift:     readback.Drift{Status: readback.DriftUnknown},
		Error:     reason,
	}
}

// logVersionReadback writes one line about the read-back to the job log: the version read, or why
// it was not read. It prints versions and the sanitized reason only.
func logVersionReadback(stdout io.Writer, rb *readback.Result) {
	if rb == nil {
		return
	}
	if rb.State == readback.StateRead && rb.ControlPlane != nil {
		fmt.Fprintf(stdout, "Version read-back: running %s (drift: %s).\n", rb.ControlPlane.Version, rb.Drift.Status)
		return
	}
	fmt.Fprintf(stdout, "Version read-back: not read: %s\n", rb.Error)
}

// probeMethod names the liveness mechanism recorded on ProbeDetail.
const probeMethod = "apiserver-readyz"

// probeAPIServer performs the bounded reachability check against the kubeconfig the caller
// already configured (KUBECONFIG is set by ConfigureKubeconfig). It dials the API server's
// `/readyz` health endpoint; on success it best-effort enriches the result with the server
// version and node readiness. It NEVER returns an error: an API server that does not answer
// within the timeout is an honest Reachable=false. All kubectl invocations are bounded by
// both a per-call --request-timeout and the context deadline so a dead endpoint cannot hang.
func probeAPIServer(ctx context.Context, timeout time.Duration, endpoint string, stdout, stderr io.Writer) *ProbeResult {
	detail := ProbeDetail{Endpoint: endpoint, Method: probeMethod}

	fmt.Fprintf(stdout, "Probing cluster API server liveness (/readyz, timeout %s)...\n", timeout)
	start := time.Now()
	out, err := runKubectlBounded(ctx, timeout, "get", "--raw=/readyz")
	detail.LatencyMs = time.Since(start).Milliseconds()

	if err != nil || strings.TrimSpace(out) != "ok" {
		reason := "API server did not answer /readyz within the probe timeout"
		if err != nil {
			reason = sanitizeProbeError(err.Error())
		} else if trimmed := strings.TrimSpace(out); trimmed != "" {
			// The endpoint answered but not "ok" (e.g. not-yet-ready) — record what it said.
			reason = "API server /readyz returned: " + truncate(trimmed, 200)
		}
		fmt.Fprintf(stderr, "Probe: cluster unreachable: %s\n", reason)
		detail.Error = reason
		message := "cluster unreachable"
		if clusterGone(reason, endpoint) {
			detail.Gone = true
			message = "cluster not found: its API server's hostname no longer exists"
		}
		return &ProbeResult{
			Reachable: false,
			Message:   message,
			Detail:    detail,
		}
	}

	detail.StatusCode = 200 // `/readyz` answered "ok"
	fmt.Fprintln(stdout, "Probe: cluster API server is reachable (/readyz=ok).")

	// Best-effort enrichment — a failure here does NOT flip reachable (the API answered).
	if v := probeServerVersion(ctx, timeout); v != "" {
		detail.ServerVersion = v
	}
	if n, ok := probeNodeReadiness(ctx, timeout); ok {
		detail.NodeCount = n.total
		detail.ReadyNodeCount = n.ready
		if n.cpOK {
			detail.ControlPlaneNodeCount = &n.cpTotal
			detail.ReadyControlPlaneNodeCount = &n.cpReady
		}
	}

	return &ProbeResult{
		Reachable: true,
		Message:   "cluster reachable",
		Detail:    detail,
	}
}

// probeServerVersion best-effort reads the Kubernetes server version from a reachable API
// server. Returns "" on any failure (enrichment only).
func probeServerVersion(ctx context.Context, timeout time.Duration) string {
	out, err := runKubectlBounded(ctx, timeout, "version", "-o", "json")
	if err != nil {
		return ""
	}
	return parseServerVersion([]byte(out))
}

// parseServerVersion pulls serverVersion.gitVersion from `kubectl version -o json` output.
// Pure (unit-testable); returns "" when the field is absent or the JSON is unparseable.
func parseServerVersion(raw []byte) string {
	var v struct {
		ServerVersion struct {
			GitVersion string `json:"gitVersion"`
		} `json:"serverVersion"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return ""
	}
	return v.ServerVersion.GitVersion
}

// nodeReadiness is what one node list says: all nodes and the control-plane nodes, with how many of
// each are Ready. cpOK is false when the control-plane count could not be parsed.
type nodeReadiness struct {
	total, ready     int
	cpTotal, cpReady int
	cpOK             bool
}

// probeNodeReadiness best-effort counts total/Ready nodes, and the control-plane nodes among them,
// on a reachable cluster from ONE node list. The bool is false (and counts ignored) when the node
// list could not be read.
func probeNodeReadiness(ctx context.Context, timeout time.Duration) (nodeReadiness, bool) {
	out, err := runKubectlBounded(ctx, timeout, "get", "nodes", "-o", "json")
	if err != nil {
		return nodeReadiness{}, false
	}
	return parseNodeReadiness([]byte(out))
}

// parseNodeReadiness reads a `kubectl get nodes -o json` list into a nodeReadiness. Pure.
func parseNodeReadiness(raw []byte) (nodeReadiness, bool) {
	r, t, perr := k8s.CountReadyNodes(raw)
	if perr != nil {
		return nodeReadiness{}, false
	}
	n := nodeReadiness{total: t, ready: r}
	if cr, ct, cerr := k8s.CountReadyControlPlaneNodes(raw); cerr == nil {
		n.cpTotal, n.cpReady, n.cpOK = ct, cr, true
	}
	return n, true
}

// runKubectlBounded runs `kubectl <args...>` against the configured KUBECONFIG, bounded by
// BOTH a kubectl --request-timeout AND the context deadline, so a dead API endpoint fails
// fast instead of hanging. KUBECONFIG is inherited from the process env (set by the
// provider's ConfigureKubeconfig).
//
// It captures stdout and stderr SEPARATELY and returns only stdout: the `/readyz` body ("ok")
// arrives on stdout, while kubectl warnings (version-skew notices, HTTP Warning headers) go
// to stderr — folding them together (CombinedOutput) would poison the exact-"ok" match and
// FALSELY report a healthy cluster unreachable. On failure the reason is taken from stderr
// (kubectl's human-readable dial/auth error), never from a bearer token.
func runKubectlBounded(ctx context.Context, timeout time.Duration, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	// Give kubectl its own request timeout slightly under the context bound so it returns a
	// clean dial error rather than being SIGKILLed at the context deadline.
	reqTimeout := timeout - 2*time.Second
	if reqTimeout < 2*time.Second {
		reqTimeout = 2 * time.Second
	}
	full := append([]string{fmt.Sprintf("--request-timeout=%s", reqTimeout.String())}, args...)
	cmd := exec.CommandContext(cctx, "kubectl", full...)
	// kubectl talks to the tenant's API server: it gets the job's credential settings, the
	// kubeconfig and the toolchain, not the runner's own environment.
	cmd.Env = sandbox.AllowlistedEnv(os.Environ(), "KUBECONFIG", "HOME", "USER", "XDG_CACHE_HOME", "XDG_CONFIG_HOME")
	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf
	if err := cmd.Run(); err != nil {
		reason := strings.TrimSpace(stderrBuf.String())
		if reason == "" {
			reason = strings.TrimSpace(stdoutBuf.String())
		}
		if reason == "" {
			reason = err.Error()
		}
		return "", fmt.Errorf("%s", sanitizeProbeError(reason))
	}
	return stdoutBuf.String(), nil
}

// sanitizeProbeError trims a probe failure message to a short, single-line, non-secret
// summary. Probe failures name endpoints and dial errors (all non-secret) — never client
// certs or tokens — but we still cap length and collapse newlines to keep the honest signal
// tidy and defend against an unexpectedly verbose upstream message.
func sanitizeProbeError(msg string) string {
	msg = strings.TrimSpace(msg)
	msg = strings.ReplaceAll(msg, "\n", " ")
	msg = strings.Join(strings.Fields(msg), " ")
	if msg == "" {
		return "unknown probe failure"
	}
	return truncate(msg, 300)
}

// truncate shortens s to at most n runes, appending an ellipsis when cut.
func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}
