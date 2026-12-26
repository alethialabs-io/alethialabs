// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/runner/internal/version"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

type RunnerAPIClient struct {
	baseURL     string
	runnerID    string
	runnerToken string
	providers   []string // cloud providers this runner can run; reported via heartbeat
	httpClient  *http.Client
}

type Job struct {
	ID              string  `json:"id"`
	UserID          string  `json:"user_id"`
	CloudIdentityID *string `json:"cloud_identity_id"`
	JobType         string  `json:"job_type"`
	ClusterID       *string `json:"cluster_id"`
	ConfigurationID *string `json:"configuration_id"`
	PlanJobID       *string `json:"plan_job_id"`
	PlanSHA256      *string `json:"plan_sha256"` // digest of the reviewed plan; see plan_binding.go
	// DestroyPlan marks a PLAN job that plans a teardown (`tofu plan -destroy`) rather than an
	// apply. The plan it saves is what a bound DESTROY applies (plan_binding.go).
	DestroyPlan bool `json:"destroy_plan"`
	// ApprovalID is the person's approval this DEPLOY or DESTROY consumed, if any. A DESTROY that
	// carries one must also carry its approved destroy plan (plan_binding.go).
	ApprovalID        *string        `json:"approval_id"`
	ConfigSnapshot    map[string]any `json:"config_snapshot"`
	ConfigurationHash *string        `json:"configuration_hash"`
	// VerifyOverride, when present, is an authorized waiver of failing verification
	// controls (elench): { controls, reason, by, expiry }. nil = no waiver.
	VerifyOverride map[string]any `json:"verify_override"`
	// CompatOverride, when present, is an authorized waiver of failing
	// version-compatibility controls (COMPAT-001 gate): { controls, reason, by,
	// expiry }. nil = no waiver.
	CompatOverride    map[string]any `json:"compat_override"`
	Status            string         `json:"status"`
	RunnerID          *string        `json:"runner_id"`
	ClaimedAt         *time.Time     `json:"claimed_at"`
	StartedAt         *time.Time     `json:"started_at"`
	CompletedAt       *time.Time     `json:"completed_at"`
	ErrorMessage      *string        `json:"error_message"`
	ExecutionMetadata map[string]any `json:"execution_metadata"`
	// Traceparent is the W3C traceparent minted at enqueue (`00-<trace-id>-<span-id>-01`).
	// Carried enqueue → claim → runner so the runner's logs/spans join the console trace.
	Traceparent string    `json:"traceparent"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

type CloudIdentity struct {
	Provider   string `json:"provider"`
	RoleArn    string `json:"role_arn"`
	ExternalID string `json:"external_id"`
	// Alibaba keyless: the RAM OIDC provider ARN passed to AssumeRoleWithOIDC.
	OidcProviderArn     string `json:"oidc_provider_arn"`
	AccountID           string `json:"account_id"`
	ProjectID           string `json:"project_id"`
	ServiceAccountEmail string `json:"service_account_email"`
	WifConfig           string `json:"wif_config"`
	TenantID            string `json:"tenant_id"`
	ClientID            string `json:"client_id"`
	SubscriptionID      string `json:"subscription_id"`
	// ResourceGroup is the one resource group a resource-group-scoped Azure connection's role is
	// assigned on; "" for the subscription scope.
	ResourceGroup string `json:"resource_group"`
	// DigitalOcean / Hetzner / Civo — scoped API token (decrypted at claim time).
	APIToken string `json:"api_token"`
	// Hetzner Object Storage (S3-compatible) access/secret key pair — DISTINCT from the
	// Cloud API token, decrypted at claim. Exported as HETZNER_S3_ACCESS_KEY /
	// HETZNER_S3_SECRET_KEY for the aminueza/minio provider. Empty when unused.
	S3AccessKey string `json:"s3_access_key"`
	S3SecretKey string `json:"s3_secret_key"`
	// OVHcloud — an OAuth2 service account. ClientID above carries its client id, ProjectID the
	// Public Cloud project; the secret (decrypted at claim) and the API endpoint (ovh-eu, ovh-ca or
	// ovh-us) ride here. Empty for every other cloud.
	ClientSecret string `json:"client_secret"`
	OVHEndpoint  string `json:"ovh_endpoint"`
	// Self-managed: no token was stored in Alethia; this (self-hosted) runner supplies
	// it from its own environment (HCLOUD_TOKEN / CIVO_TOKEN / DIGITALOCEAN_ACCESS_TOKEN).
	SelfManaged bool `json:"self_managed"`
}

// ConnectorCredential is a decrypted api_key credential for a pluggable
// connector (Cloudflare, Vault, …), attached at claim time only — never in the
// config_snapshot.
type ConnectorCredential struct {
	Category    string            `json:"category"`
	Slug        string            `json:"slug"`
	Credentials map[string]string `json:"credentials"`
}

type ClaimResponse struct {
	Job                  *Job                  `json:"job"`
	CloudIdentity        *CloudIdentity        `json:"cloud_identity"`
	ConnectorCredentials []ConnectorCredential `json:"connector_credentials"`
	// DesignFileBundle is a DESIGN_FILE job's frozen inputs when its snapshot references them by
	// `{ ref, sha256 }` instead of carrying them inline (apps/console/lib/runners/claim-grants.ts,
	// `designFileBundle`). Base64 on the wire; checked against the snapshot's sha256 before use
	// (design_file.go). Absent for every other job.
	DesignFileBundle []byte `json:"design_file_bundle,omitempty"`
}

func NewRunnerAPIClient(baseURL, runnerID, runnerToken string) *RunnerAPIClient {
	return &RunnerAPIClient{
		baseURL:     fmt.Sprintf("%s/api", baseURL),
		runnerID:    runnerID,
		runnerToken: runnerToken,
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
}

func (c *RunnerAPIClient) setRunnerHeaders(req *http.Request) {
	req.Header.Set("X-Runner-ID", c.runnerID)
	req.Header.Set("X-Runner-Token", c.runnerToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", fmt.Sprintf("runner/%s", version.Version))
	// Which config_snapshot keys this build decodes, so the console serves a new key only to a runner
	// that can read it (see types.RunnerCapabilitiesHeader).
	req.Header.Set(types.RunnerCapabilitiesHeader, strings.Join(types.RunnerSnapshotCapabilities, ","))
}

func (c *RunnerAPIClient) Heartbeat() ([]string, error) {
	payload, _ := json.Marshal(map[string]any{
		"version":   version.Version,
		"providers": c.providers, // nil → JSON null → server keeps existing (claims any)
	})
	req, err := http.NewRequest("POST", c.baseURL+"/runners/heartbeat", bytes.NewBuffer(payload))
	if err != nil {
		return nil, err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("heartbeat request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("heartbeat returned status %d", resp.StatusCode)
	}
	// The body carries the ids of the jobs this runner must stop: the ones the console cancelled
	// (fallback cancel delivery) and the ones stale-job recovery failed while this runner still held
	// them (#9468, the only path that tells it). An older console omits the field → empty slice → no
	// fallback cancels, which is fine.
	var body struct {
		CancelledJobIDs []string `json:"cancelled_job_ids"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		// A malformed/empty body must not fail liveness — the heartbeat itself succeeded.
		return nil, nil
	}
	return body.CancelledJobIDs, nil
}

func (c *RunnerAPIClient) ClaimJob() (*ClaimResponse, error) {
	req, err := http.NewRequest("POST", c.baseURL+"/jobs/claim", nil)
	if err != nil {
		return nil, err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("claim request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("claim returned status %d", resp.StatusCode)
	}

	var result ClaimResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, fmt.Errorf("failed to decode claim response: %w", err)
	}

	return &result, nil
}

// WakeEvent is a typed push-dispatch event carried on the wake SSE stream. Type "wake"
// means "a job became claimable" (the runner attempts a claim); type "cancel" targets a
// specific in-flight job by JobID (the runner tears it down mid-flight). The console emits
// these as `data: {"type":"…","job_id":"…"}`; a bare legacy `data: wake` line (no JSON) is
// parsed as a wake for back-compat.
type WakeEvent struct {
	Type  string `json:"type"`
	JobID string `json:"job_id"`
}

// parseWakeLine parses one SSE line into a WakeEvent. It returns (event, true) only for a
// "data:" line; comment/blank lines return (_, false). A data payload that isn't the typed
// JSON object (e.g. the legacy `data: wake`) is treated as a plain wake so an older console
// still drives claims.
func parseWakeLine(line string) (WakeEvent, bool) {
	if !strings.HasPrefix(line, "data:") {
		return WakeEvent{}, false
	}
	payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
	var ev WakeEvent
	if err := json.Unmarshal([]byte(payload), &ev); err != nil || ev.Type == "" {
		return WakeEvent{Type: "wake"}, true // legacy `data: wake` (or any non-typed payload)
	}
	return ev, true
}

// StreamWake holds an SSE connection to the push-dispatch endpoint and invokes onEvent for
// every typed event (a wake, or a cancel targeting one of this runner's jobs). It blocks
// until the stream ends or ctx is cancelled, then returns — the caller reconnects with
// backoff. Uses a no-timeout client (the connection is long-lived); ctx governs its lifetime.
// SSE wake-stream tunables (vars so tests can shorten them). The server heartbeats every ~10s and a
// 45s gap marks the runner OFFLINE, so the idle deadline sits between: long enough that a healthy
// stream never trips it, short enough to reconnect before the server sweeps us.
var (
	wakeResponseHeaderTimeout = 30 * time.Second
	wakeIdleTimeout           = 35 * time.Second
)

// wakeStreamClient returns a client for the long-lived SSE wake stream: NO overall Timeout (the
// stream is meant to stay open) but it REUSES the base client's transport, so a custom proxy/TLS
// applies to the wake stream too, plus a response-header deadline so a server that accepts the
// connection but never responds is caught rather than hanging forever (#953).
func (c *RunnerAPIClient) wakeStreamClient() *http.Client {
	var tr *http.Transport
	if base, ok := c.httpClient.Transport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = http.DefaultTransport.(*http.Transport).Clone()
	}
	tr.ResponseHeaderTimeout = wakeResponseHeaderTimeout
	return &http.Client{Timeout: 0, Transport: tr}
}

func (c *RunnerAPIClient) StreamWake(ctx context.Context, onEvent func(WakeEvent)) error {
	// A context we cancel if the stream goes idle, so a silently half-open connection unblocks
	// scanner.Scan() and the caller reconnects with backoff instead of hanging forever (#953).
	streamCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	req, err := http.NewRequestWithContext(streamCtx, "GET", c.baseURL+"/runners/wake", nil)
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)
	req.Header.Set("Accept", "text/event-stream")

	resp, err := c.wakeStreamClient().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("wake stream returned status %d", resp.StatusCode)
	}

	// Idle watchdog: if no line — data OR a heartbeat comment — arrives within wakeIdleTimeout, the
	// connection is dead; cancel the request so the read unblocks and the caller reconnects.
	idle := time.AfterFunc(wakeIdleTimeout, cancel)
	defer idle.Stop()

	scanner := bufio.NewScanner(resp.Body)
	for scanner.Scan() {
		idle.Reset(wakeIdleTimeout)
		// SSE: "data: …" lines carry events; ":" comments are heartbeats (ignored).
		if ev, ok := parseWakeLine(scanner.Text()); ok {
			onEvent(ev)
		}
	}
	return scanner.Err()
}

// ErrJobNotOwned is what UpdateJobStatus returns when the console REFUSES the post because this
// runner no longer owns the job — the console answers 409 for exactly that (update_job_status
// raises SQLSTATE AL409). It happens when stale-job recovery requeued the job out from under a
// runner that was still working it (#5162). It is not a transient error and retrying cannot fix
// it: the job belongs to whoever claims it next, so the caller must stop the job's remaining side
// effects rather than carry on unowned.
var ErrJobNotOwned = errors.New("the console refused the status post: this runner no longer owns the job")

// UpdateJobStatus posts a status transition (and optional execution_metadata merge) for a job.
// A 409 is returned as ErrJobNotOwned (wrapped) so callers can tell a lost claim from a transient
// failure; every other non-200 is a plain error.
func (c *RunnerAPIClient) UpdateJobStatus(jobID, status, errorMessage string, executionMetadata map[string]any) error {
	payload := map[string]any{
		"status": status,
	}
	if errorMessage != "" {
		payload["error_message"] = errorMessage
	}
	if executionMetadata != nil {
		payload["execution_metadata"] = executionMetadata
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	req, err := http.NewRequest("PUT", fmt.Sprintf("%s/jobs/%s/status", c.baseURL, jobID), bytes.NewBuffer(body))
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("update status request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusConflict {
		return fmt.Errorf("update status to %s: %w", status, ErrJobNotOwned)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("update status returned status %d", resp.StatusCode)
	}
	return nil
}

func (c *RunnerAPIClient) SendLog(jobID, logChunk, streamType, traceparent string) error {
	payload := map[string]string{
		"log_chunk":   logChunk,
		"stream_type": streamType,
	}
	// Carry the job's trace so the console stamps job_logs.traceparent (insert_job_log
	// falls back to the job's own traceparent when this is absent).
	if traceparent != "" {
		payload["traceparent"] = traceparent
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	req, err := http.NewRequest("POST", fmt.Sprintf("%s/jobs/%s/logs", c.baseURL, jobID), bytes.NewBuffer(body))
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("send log request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return fmt.Errorf("send log returned status %d", resp.StatusCode)
	}
	return nil
}

func (c *RunnerAPIClient) UploadPlanArtifact(jobID, filePath string) error {
	data, err := os.ReadFile(filePath)
	if err != nil {
		return fmt.Errorf("failed to read plan file: %w", err)
	}

	req, err := http.NewRequest("POST", fmt.Sprintf("%s/jobs/%s/plan-artifact", c.baseURL, jobID), bytes.NewReader(data))
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)
	req.Header.Set("Content-Type", "application/octet-stream")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("upload plan artifact failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusCreated {
		return fmt.Errorf("upload plan artifact returned status %d", resp.StatusCode)
	}
	return nil
}

func (c *RunnerAPIClient) DownloadPlanArtifact(jobID, destPath string) error {
	req, err := http.NewRequest("GET", fmt.Sprintf("%s/jobs/%s/plan-artifact", c.baseURL, jobID), nil)
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("download plan artifact failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return fmt.Errorf("plan artifact not found (expired or missing)")
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download plan artifact returned status %d", resp.StatusCode)
	}

	out, err := os.Create(destPath)
	if err != nil {
		return fmt.Errorf("failed to create dest file: %w", err)
	}
	defer out.Close()

	if _, err := io.Copy(out, resp.Body); err != nil {
		return fmt.Errorf("failed to write plan artifact: %w", err)
	}
	return nil
}

// GitToken is a git token the console minted for one repo, with the provider it says minted it.
// Token is "" when the console issued none. Provider is "github", "gitlab" or "bitbucket", or ""
// from a console that predates the field; it picks the username sent with the token
// (git.TokenUsername), because Bitbucket refuses a token under GitHub's `x-access-token` (#6599).
type GitToken struct {
	Token    string
	Provider string
	// Source is "installation" when the token is a GitHub App installation token (#8231), and "bot"
	// when it was minted from the org's GitLab or Bitbucket bot credential (#9434); the in-cluster
	// refresher can renew both (#9423). "" otherwise (the job owner's OAuth token).
	Source string
}

// FetchGitToken mints the job owner's git provider token for repoURL: the console resolves the
// provider from THAT repo's host (validated against the job's repos), and the token is for that
// repo alone. Every caller names its repo (through Runner.fetchRepoToken); an empty repoURL is the
// request older runners send, which the console answers only for a job with a single repo. The
// provider the console resolved comes back with the token, so the runner never re-derives it from
// the host — a self-hosted GitLab host is configured on the console, not here.
func (c *RunnerAPIClient) FetchGitToken(jobID, repoURL string) (GitToken, error) {
	endpoint := fmt.Sprintf("%s/jobs/%s/git-token", c.baseURL, jobID)
	if repoURL != "" {
		endpoint += "?repo=" + url.QueryEscape(repoURL)
	}
	req, err := http.NewRequest("POST", endpoint, nil)
	if err != nil {
		return GitToken{}, err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return GitToken{}, fmt.Errorf("fetch git token request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		// The console explains a refusal in an {"error": "..."} body (e.g. a repo on a host that is
		// not a configured git provider, #6600) — carry it into the job log instead of a bare code.
		if msg := consoleErrorMessage(resp.Body); msg != "" {
			return GitToken{}, fmt.Errorf("fetch git token returned status %d: %s", resp.StatusCode, msg)
		}
		return GitToken{}, fmt.Errorf("fetch git token returned status %d", resp.StatusCode)
	}

	var result struct {
		Token    *string `json:"token"`
		Provider string  `json:"provider"`
		Source   string  `json:"source"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return GitToken{}, fmt.Errorf("failed to decode git token response: %w", err)
	}

	if result.Token == nil {
		return GitToken{}, nil
	}
	return GitToken{Token: *result.Token, Provider: result.Provider, Source: result.Source}, nil
}

// GitopsBindingRequest registers an environment's GitOps credential binding (#9423): the GitHub repos
// the in-cluster refresher renews and, on the second call, the cluster's ServiceAccount issuer and
// PUBLIC keys.
type GitopsBindingRequest struct {
	Repos  []string        `json:"repos"`
	Issuer string          `json:"issuer,omitempty"`
	JWKS   json.RawMessage `json:"jwks,omitempty"`
}

// GitopsBinding is the console's answer: the names the refresher is rendered with.
type GitopsBinding struct {
	BindingID      string `json:"binding_id"`
	Audience       string `json:"audience"`
	ServiceAccount string `json:"service_account"`
	Namespace      string `json:"namespace"`
}

// RegisterGitopsBinding upserts the job environment's GitOps credential binding through
// POST /jobs/:id/gitops-binding. The request carries no secret: repo URLs and public keys only.
func (c *RunnerAPIClient) RegisterGitopsBinding(jobID string, reqBody GitopsBindingRequest) (GitopsBinding, error) {
	body, err := json.Marshal(reqBody)
	if err != nil {
		return GitopsBinding{}, err
	}
	req, err := http.NewRequest("POST", fmt.Sprintf("%s/jobs/%s/gitops-binding", c.baseURL, jobID), bytes.NewReader(body))
	if err != nil {
		return GitopsBinding{}, err
	}
	c.setRunnerHeaders(req)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return GitopsBinding{}, fmt.Errorf("register gitops binding request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		// The console's refusal names a typed code (console_url_unset, provider_not_supported, …);
		// it carries no secret, so it is quoted into the job log as the reason.
		var refusal struct {
			Code string `json:"code"`
		}
		_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&refusal)
		return GitopsBinding{}, fmt.Errorf("register gitops binding returned status %d %s", resp.StatusCode, refusal.Code)
	}
	var out GitopsBinding
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&out); err != nil {
		return GitopsBinding{}, fmt.Errorf("failed to decode gitops binding response: %w", err)
	}
	if out.BindingID == "" || out.Audience == "" || out.ServiceAccount == "" {
		return GitopsBinding{}, fmt.Errorf("the gitops binding response is incomplete")
	}
	return out, nil
}

// DeleteGitopsBinding deletes the job environment's GitOps credential binding through
// DELETE /jobs/:id/gitops-binding (#9446), after a deploy removed the environment's refresher. Deleting
// an absent binding succeeds. A console that predates the call answers 404 or 405 with no typed code,
// reported as errGitopsBindingDeleteUnsupported so the caller can stay quiet about it.
func (c *RunnerAPIClient) DeleteGitopsBinding(jobID string) error {
	req, err := http.NewRequest("DELETE", fmt.Sprintf("%s/jobs/%s/gitops-binding", c.baseURL, jobID), nil)
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("delete gitops binding request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		return nil
	}
	// A refusal names a typed code (job_not_running, runner_not_owner, …) and carries no secret. A
	// 404/405 with no code is a route this console does not have.
	var refusal struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&refusal)
	if refusal.Code == "" && (resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed) {
		return errGitopsBindingDeleteUnsupported
	}
	return fmt.Errorf("delete gitops binding returned status %d %s", resp.StatusCode, refusal.Code)
}

// errGitopsBindingDeleteUnsupported is a console that has no DELETE /jobs/:id/gitops-binding yet.
var errGitopsBindingDeleteUnsupported = errors.New("the console does not support deleting a gitops binding")

// consoleErrorMessage reads the "error" field of a console JSON error body, bounded to 4 KiB.
// It returns "" when the body is absent, is not JSON, or carries no error string.
func consoleErrorMessage(body io.Reader) string {
	var payload struct {
		Error string `json:"error"`
	}
	if err := json.NewDecoder(io.LimitReader(body, 4096)).Decode(&payload); err != nil {
		return ""
	}
	return strings.TrimSpace(payload.Error)
}

// FetchAddonSecrets fetches the decrypted secret-knob values for the job's enabled add-ons
// (W4.5 #640 — the git-token pattern: values never ride the config snapshot; the runner
// that owns the job pulls them at execution time and seeds each add-on's in-cluster
// Secret). Returns addon id → field key → plaintext. Values must never be logged.
func (c *RunnerAPIClient) FetchAddonSecrets(jobID string) (map[string]map[string]string, error) {
	req, err := http.NewRequest("POST", fmt.Sprintf("%s/jobs/%s/addon-secrets", c.baseURL, jobID), nil)
	if err != nil {
		return nil, err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch addon secrets request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fetch addon secrets returned status %d", resp.StatusCode)
	}

	var result struct {
		Secrets map[string]map[string]string `json:"secrets"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, fmt.Errorf("failed to decode addon secrets response: %w", err)
	}
	return result.Secrets, nil
}

// FetchFabricTalosconfig fetches the placement Fabric's admin talosconfig (decrypted server-side) over
// the authenticated job channel, so a hetzner namespace/vcluster placement can mint a fresh kubeconfig
// from it via the Talos machine API (Talos has no cloud API to re-mint by name). Returns "" (not an error)
// when the Fabric has none yet — the placement then fails closed in the mint path. #1389.
func (c *RunnerAPIClient) FetchFabricTalosconfig(jobID string) (string, error) {
	req, err := http.NewRequest("GET", fmt.Sprintf("%s/jobs/%s/talosconfig", c.baseURL, jobID), nil)
	if err != nil {
		return "", err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch talosconfig request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetch talosconfig returned status %d", resp.StatusCode)
	}
	var result struct {
		Talosconfig *string `json:"talosconfig"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", fmt.Errorf("failed to decode talosconfig response: %w", err)
	}
	if result.Talosconfig == nil {
		return "", nil
	}
	return *result.Talosconfig, nil
}

// PutFabricTalosconfig writes the Fabric's admin talosconfig back to the console (which encrypts it at
// rest) after the Fabric's dedicated apply — the one moment the Talos-emitted talosconfig output exists.
// The console gates this to the Fabric-owning dedicated hetzner job. #1389.
func (c *RunnerAPIClient) PutFabricTalosconfig(jobID, talosconfig string) error {
	body, err := json.Marshal(map[string]string{"talosconfig": talosconfig})
	if err != nil {
		return err
	}
	req, err := http.NewRequest("PUT", fmt.Sprintf("%s/jobs/%s/talosconfig", c.baseURL, jobID), bytes.NewReader(body))
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("put talosconfig request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("put talosconfig returned status %d", resp.StatusCode)
	}
	return nil
}

// FetchStateToken mints a per-job tofu-state token from the console. The runner presents it
// to OpenTofu's http state backend as the HTTP Basic password (TF_HTTP_PASSWORD); the console
// derives the state object key server-side from the job and authorizes on the signed sub=jobID.
func (c *RunnerAPIClient) FetchStateToken(jobID string) (string, error) {
	req, err := http.NewRequest("POST", fmt.Sprintf("%s/jobs/%s/state-token", c.baseURL, jobID), nil)
	if err != nil {
		return "", err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch state token request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetch state token returned status %d", resp.StatusCode)
	}

	var result struct {
		Token *string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", fmt.Errorf("failed to decode state token response: %w", err)
	}
	if result.Token == nil {
		return "", fmt.Errorf("state token response was empty")
	}
	return *result.Token, nil
}

// PurgeProjectState deletes the project's tofu state object after a successful destroy.
// The state proxy authorizes with the per-job state token (HTTP Basic password), not the
// runner headers — tofu's http backend leaves an empty state object behind on destroy, so
// this is best-effort cleanup.
func (c *RunnerAPIClient) PurgeProjectState(jobID, stateToken string) error {
	req, err := http.NewRequest("DELETE", fmt.Sprintf("%s/jobs/%s/state", c.baseURL, jobID), nil)
	if err != nil {
		return err
	}
	req.SetBasicAuth("alethia", stateToken)
	req.Header.Set("User-Agent", fmt.Sprintf("runner/%s", version.Version))

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("purge state request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("purge state returned status %d", resp.StatusCode)
	}
	return nil
}

// jobIDBody encodes the { job_id } payload the cloud-token mint routes require to bind the
// mint to the job being provisioned (the console verifies the runner owns that job).
func jobIDBody(jobID string) *bytes.Buffer {
	b, _ := json.Marshal(map[string]string{"job_id": jobID})
	return bytes.NewBuffer(b)
}

// FetchAzureToken mints a short-lived OIDC assertion for keyless Azure provisioning. The console
// holds the issuer signing key; the runner presents this token to OpenTofu's azurerm provider
// (ARM_OIDC_TOKEN), which exchanges it for an ARM access token — no client secret on the runner.
func (c *RunnerAPIClient) FetchAzureToken(jobID string) (string, error) {
	req, err := http.NewRequest("POST", c.baseURL+"/runners/azure-token", jobIDBody(jobID))
	if err != nil {
		return "", err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch azure token request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetch azure token returned status %d", resp.StatusCode)
	}

	var result struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", fmt.Errorf("failed to decode azure token response: %w", err)
	}
	if result.Token == "" {
		return "", fmt.Errorf("azure token response was empty")
	}
	return result.Token, nil
}

// FetchAwsToken mints a short-lived OIDC assertion for keyless AWS provisioning. The managed runner has no
// ambient AWS identity, so it exchanges the assertion DIRECTLY for the customer's provisioner role via
// AssumeRoleWithWebIdentity (a web-identity token file the SDK re-reads) — the customer role trusts the
// Alethia issuer, so there is no platform AWS account in the path and no access key on the runner.
func (c *RunnerAPIClient) FetchAwsToken(jobID string) (*AwsFederation, error) {
	req, err := http.NewRequest("POST", c.baseURL+"/runners/aws-token", jobIDBody(jobID))
	if err != nil {
		return nil, err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch aws token request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fetch aws token returned status %d", resp.StatusCode)
	}

	var result struct {
		Token  string `json:"token"`
		Region string `json:"region"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, fmt.Errorf("failed to decode aws token response: %w", err)
	}
	if result.Token == "" {
		return nil, fmt.Errorf("aws token response was incomplete")
	}
	return &AwsFederation{
		Token:  result.Token,
		Region: result.Region,
	}, nil
}

// FetchAlibabaToken mints a short-lived OIDC assertion for keyless Alibaba provisioning. The console holds
// the issuer signing key; the runner writes this token to a file the alicloud provider reads to run an
// anonymous AssumeRoleWithOIDC — no AccessKey on the runner.
func (c *RunnerAPIClient) FetchAlibabaToken(jobID string) (string, error) {
	req, err := http.NewRequest("POST", c.baseURL+"/runners/alibaba-token", jobIDBody(jobID))
	if err != nil {
		return "", err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch alibaba token request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetch alibaba token returned status %d", resp.StatusCode)
	}

	var result struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", fmt.Errorf("failed to decode alibaba token response: %w", err)
	}
	if result.Token == "" {
		return "", fmt.Errorf("alibaba token response was empty")
	}
	return result.Token, nil
}

// FetchGcpToken mints a short-lived OIDC assertion for keyless (DIRECT-OIDC) GCP provisioning. The runner
// writes this token to a file the google WIF config's credential_source points at; google-auth re-reads it
// to exchange for a GCP access token — no AWS hop, no service-account key.
func (c *RunnerAPIClient) FetchGcpToken(jobID string) (string, error) {
	req, err := http.NewRequest("POST", c.baseURL+"/runners/gcp-token", jobIDBody(jobID))
	if err != nil {
		return "", err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch gcp token request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetch gcp token returned status %d", resp.StatusCode)
	}

	var result struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", fmt.Errorf("failed to decode gcp token response: %w", err)
	}
	if result.Token == "" {
		return "", fmt.Errorf("gcp token response was empty")
	}
	return result.Token, nil
}

func (c *RunnerAPIClient) UpdateRunnerMetadata(runnerID string, metadata map[string]any) error {
	body, err := json.Marshal(metadata)
	if err != nil {
		return err
	}

	req, err := http.NewRequest("PATCH", fmt.Sprintf("%s/runners/%s/metadata", c.baseURL, runnerID), bytes.NewBuffer(body))
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("update runner metadata failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("update runner metadata returned status %d", resp.StatusCode)
	}
	return nil
}

func (c *RunnerAPIClient) DeleteRunner(runnerID string) error {
	req, err := http.NewRequest("DELETE", fmt.Sprintf("%s/runners/%s", c.baseURL, runnerID), nil)
	if err != nil {
		return err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("delete runner failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("delete runner returned status %d", resp.StatusCode)
	}
	return nil
}

func (c *RunnerAPIClient) GetJob(jobID string) (*Job, error) {
	req, err := http.NewRequest("GET", fmt.Sprintf("%s/jobs/%s", c.baseURL, jobID), nil)
	if err != nil {
		return nil, err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("get job request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("get job returned status %d", resp.StatusCode)
	}

	var job Job
	if err := json.NewDecoder(resp.Body).Decode(&job); err != nil {
		return nil, fmt.Errorf("failed to decode job response: %w", err)
	}

	return &job, nil
}
