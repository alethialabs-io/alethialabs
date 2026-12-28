// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/compat"
	"github.com/alethialabs-io/alethialabs/packages/core/drift"
	"github.com/alethialabs-io/alethialabs/packages/core/iacsafety"
	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// This file is the single source of truth for the serialized untrusted work. The
// stage* payloads describe a job's work WITHOUT secrets (git/state tokens cross via the
// child's allowlisted env, not the workdir payload); the run*Stage functions reconstruct
// the provisioner params and run the work, writing result.json into the workdir. BOTH
// the in-process Passthrough closure (parent) and the re-exec'd container child call the
// SAME run*Stage function, so the two backends can never diverge.

// stageDeployPayload reconstructs provisioner.DeployParams for a deploy (DryRun=false)
// or plan (DryRun=true). ProjectConfig's json:"-" fields (CloudAccountID,
// ConnectorCredentials) are dropped by JSON, so they are carried explicitly and
// reattached in runDeployStage.
type stageDeployPayload struct {
	ProjectConfig  *types.ProjectConfig `json:"project_config"`
	CloudAccountID string               `json:"cloud_account_id"`
	// CloudResourceGroup is ProjectConfig.CloudResourceGroup (a resource-group-scoped Azure
	// connection's one group), which JSON drops like CloudAccountID; without it the template
	// would deploy as if the connection were subscription-scoped.
	CloudResourceGroup   string                      `json:"cloud_resource_group,omitempty"`
	ConnectorCredentials []types.ConnectorCredential `json:"connector_credentials"`
	Provider             string                      `json:"provider"`
	DryRun               bool                        `json:"dry_run"`
	PlanFile             string                      `json:"plan_file,omitempty"`
	TemplatesDir         string                      `json:"templates_dir"`
	CategoriesDir        string                      `json:"categories_dir"`
	InfracostToken       string                      `json:"infracost_token,omitempty"`
	VerifyOverride       *verify.Override            `json:"verify_override,omitempty"`
	CompatOverride       *compat.Override            `json:"compat_override,omitempty"`
	// CostCeilingMonthlyUSD fail-closes a real apply whose Infracost estimate exceeds it
	// (0 ⇒ disabled). Read from ALETHIA_COST_CEILING_MONTHLY_USD in the parent and carried
	// in the payload so it survives the sandbox boundary (the container child sees no env).
	CostCeilingMonthlyUSD float64 `json:"cost_ceiling_monthly_usd,omitempty"`
	// SpendPolicy is the pre-apply shape control for clouds the ceiling cannot price (#2385).
	// Read from ALETHIA_SPEND_* in the parent and carried in the payload for the same reason as
	// the ceiling: the container child sees no env.
	SpendPolicy     provisioner.SpendPolicy `json:"spend_policy,omitempty"`
	StateConsoleURL string                  `json:"state_console_url"`
	JobID           string                  `json:"job_id"`
	// GitProviders is ProjectConfig.GitProviders (repo URL → the provider the console named for its
	// token), which JSON drops. It is not a secret, so it rides the payload, and runDeployStage puts
	// it back so each clone and ArgoCD credential is sent with its provider's username (#6599).
	GitProviders map[string]string `json:"git_providers,omitempty"`
	// GitRefresher is the GitOps credential binding the parent registered (#9423). Not a secret: a
	// binding id, an audience, a ServiceAccount name, the console URL and repo URLs.
	GitRefresher *provisioner.GitCredentialRefresher `json:"git_refresher,omitempty"`
	// GitRefresherHold: the parent had GitHub App repos but could not register them (#9446), so the
	// stage leaves the environment's refresher alone (provisioner.DeployParams.GitRefresherHold).
	GitRefresherHold bool `json:"git_refresher_hold,omitempty"`
}

// stageDestroyPayload reconstructs provisioner.DestroyParams for a teardown (DryRun=false) or a
// destroy-mode plan (DryRun=true), the same split stageDeployPayload makes for deploy and plan.
type stageDestroyPayload struct {
	ProjectConfig  *types.ProjectConfig `json:"project_config"`
	CloudAccountID string               `json:"cloud_account_id"`
	// CloudResourceGroup is ProjectConfig.CloudResourceGroup (a resource-group-scoped Azure
	// connection's one group), which JSON drops like CloudAccountID; without it the template
	// would deploy as if the connection were subscription-scoped.
	CloudResourceGroup   string                      `json:"cloud_resource_group,omitempty"`
	ConnectorCredentials []types.ConnectorCredential `json:"connector_credentials"`
	Provider             string                      `json:"provider"`
	TemplatesDir         string                      `json:"templates_dir"`
	CategoriesDir        string                      `json:"categories_dir"`
	StateConsoleURL      string                      `json:"state_console_url"`
	JobID                string                      `json:"job_id"`
	// DryRun plans the teardown (RunDestroyPlan), saving the plan file at PlanOutFile under the
	// workdir; the stage hands its bytes back in result.json. Nothing is destroyed.
	DryRun      bool   `json:"dry_run,omitempty"`
	PlanOutFile string `json:"plan_out_file,omitempty"`
	// PlanFile is the reviewed destroy plan, already checked against the job's digest by the parent;
	// the teardown applies exactly it (RunDestroy with PlanFile).
	PlanFile string `json:"plan_file,omitempty"`
}

// stageChartScanPayload reconstructs a chart-safety scan. The chart is already cloned by
// the PARENT into the workdir (which needs the git token + egress); the stage only runs
// `helm template` + verify on the local chart dir — zero secrets, deny-all egress.
type stageChartScanPayload struct {
	ChartDir string         `json:"chart_dir"` // absolute path inside the (mounted) workdir
	Values   map[string]any `json:"values,omitempty"`
	JobID    string         `json:"job_id"`
}

// stageIacScanPayload reconstructs a bring-your-own IaC safety scan. The module is
// already cloned + pinned by the PARENT into the workdir (which needs the git token +
// egress); the stage runs the parse-only iacsafety gate + `tofu init -backend=false` +
// `tofu validate` on the local module dir. It carries ZERO secrets (no git token, no
// state token, no cloud creds) but DOES need egress (tofu init fetches provider plugins).
type stageIacScanPayload struct {
	ModuleDir string `json:"module_dir"` // absolute path inside the (mounted) workdir
	CommitSHA string `json:"commit_sha"` // the pinned commit the scan runs over
	// IacVersion is ignored since IAC-P2d: the scan resolves the engine from the module itself
	// (tofu.Resolve, with no environment), because the project's stored `iac_version` is not an
	// engine input. It stays so a payload from an older parent still decodes.
	IacVersion string `json:"iac_version,omitempty"`
	JobID      string `json:"job_id"`
}

// stageDriftPayload reconstructs a refresh-only drift run for a BYO IaC module. Like
// deploy/plan/destroy the untrusted customer tofu runs through the sandbox seam; the
// git/state tokens cross via the child's allowlisted env (stageSecrets), not the payload.
type stageDriftPayload struct {
	// GitProviders is ProjectConfig.GitProviders, carried explicitly as in stageDeployPayload.
	GitProviders   map[string]string    `json:"git_providers,omitempty"`
	ProjectConfig  *types.ProjectConfig `json:"project_config"`
	CloudAccountID string               `json:"cloud_account_id"`
	// CloudResourceGroup is ProjectConfig.CloudResourceGroup (a resource-group-scoped Azure
	// connection's one group), which JSON drops like CloudAccountID; without it the template
	// would deploy as if the connection were subscription-scoped.
	CloudResourceGroup string `json:"cloud_resource_group,omitempty"`
	Provider           string `json:"provider"`
	TemplatesDir       string `json:"templates_dir,omitempty"`
	CategoriesDir      string `json:"categories_dir,omitempty"`
	StateConsoleURL    string `json:"state_console_url"`
	JobID              string `json:"job_id"`
	// Bundled is a drift run over Alethia's bundled templates rather than a BYO module: it also
	// reads the cluster's evidence for the drift classification and runs the day-2 inspection, and
	// hands that inspection back in result.json (DayTwo). Both need the workspace outputs, which
	// therefore never leave the stage.
	Bundled bool `json:"bundled,omitempty"`
	// ConnectorCredentials is ProjectConfig.ConnectorCredentials, which JSON drops.
	ConnectorCredentials []types.ConnectorCredential `json:"connector_credentials,omitempty"`
}

// stageSecrets are per-job secrets sourced by the caller: the parent fills them from its
// scope and hands the Go value to the in-process closure (Passthrough) AND renders them onto
// sandbox.Spec.Secrets (specSecrets); the container child fills them from its env
// (stageSecretsFromEnv), which the backend built from that Spec field for this job only.
type stageSecrets struct {
	// GitToken is the token requested for the apps-destination repo on a deploy, or for the BYO
	// IaC module repo on a drift — the one repo that stage uses it for.
	GitToken   string
	StateToken string
	// GitTokens maps each other repo a deploy or plan clones (the BYO IaC module, each BYO git
	// chart) → the token requested for exactly that repo (see git_tokens.go). Crosses the
	// container boundary as a JSON-encoded ALETHIA_STAGE_GIT_TOKENS env var.
	GitTokens map[string]string
	// AddonSecrets maps add-on id → secret field key → plaintext (W4.5 #640), fetched by the
	// parent over the authenticated job channel (FetchAddonSecrets). Crosses the container
	// boundary as a JSON-encoded ALETHIA_STAGE_ADDON_SECRETS env var — never the payload,
	// which is persisted to stage.json in the workdir.
	AddonSecrets map[string]map[string]string
	// TalosConfig is a hetzner-talos Fabric's admin talosconfig (#1389), fetched by the parent over the
	// authenticated job channel (FetchFabricTalosconfig) for a namespace/vcluster placement, so the stage
	// can mint a fresh kubeconfig from it (newTalosKubeconfigMinter → DeployParams.TalosKubeconfig).
	// Crosses the container boundary as ALETHIA_STAGE_TALOS_CONFIG — never the persisted payload.
	TalosConfig string
}

// specSecrets renders the secrets onto sandbox.Spec.Secrets — the per-job channel the container
// backend injects into THIS job's child env (#5151). It is the exact inverse of
// stageSecretsFromEnv, which the child reads them back with. The runner never publishes them to
// its own process env: that env is shared by every job the process runs and readable on /proc.
// Empty fields are omitted; a map that fails to encode is omitted rather than sent half-formed.
func (s stageSecrets) specSecrets() map[string]string {
	out := map[string]string{}
	put := func(key, v string) {
		if v != "" {
			out[key] = v
		}
	}
	put(sandbox.EnvStateToken, s.StateToken)
	put(sandbox.EnvGitToken, s.GitToken)
	put(sandbox.EnvTalosConfig, s.TalosConfig)
	if len(s.GitTokens) > 0 {
		if b, err := json.Marshal(s.GitTokens); err == nil {
			out[sandbox.EnvGitTokens] = string(b)
		}
	}
	if len(s.AddonSecrets) > 0 {
		if b, err := json.Marshal(s.AddonSecrets); err == nil {
			out[sandbox.EnvAddonSecrets] = string(b)
		}
	}
	return out
}

// stageSecretsFromEnv is the child's half of the channel: it reads back the secrets the parent
// put on sandbox.Spec.Secrets, which the container backend delivered as this child's env.
func stageSecretsFromEnv() stageSecrets {
	gitTokens := map[string]string{}
	if raw := os.Getenv(sandbox.EnvGitTokens); raw != "" {
		_ = json.Unmarshal([]byte(raw), &gitTokens)
	}
	addonSecrets := map[string]map[string]string{}
	if raw := os.Getenv(sandbox.EnvAddonSecrets); raw != "" {
		_ = json.Unmarshal([]byte(raw), &addonSecrets)
	}
	return stageSecrets{
		GitToken:     os.Getenv(sandbox.EnvGitToken),
		StateToken:   os.Getenv(sandbox.EnvStateToken),
		GitTokens:    gitTokens,
		AddonSecrets: addonSecrets,
		TalosConfig:  os.Getenv(sandbox.EnvTalosConfig),
	}
}

// stageResult is written to result.json by the run*Stage functions and read back by the
// parent (readPlanResult / readVerifyReport).
type stageResult struct {
	PlanResult   json.RawMessage `json:"plan_result,omitempty"`
	VerifyReport json.RawMessage `json:"verify_report,omitempty"`
	IacReport    json.RawMessage `json:"iac_report,omitempty"`
	DriftPosture json.RawMessage `json:"drift_posture,omitempty"`
	// ChartWorkloads is the W5 Path A DESCRIBE output of a chart scan — the []types.ChartWorkload
	// extracted from the same rendered manifests the verify report runs over. Carried beside the
	// verify report and posted to execution_metadata.chart_workloads.
	ChartWorkloads json.RawMessage `json:"chart_workloads,omitempty"`
	// ClusterKeys is a cluster_keys stage's read of the cluster's ServiceAccount issuer and public
	// keys (#9522).
	ClusterKeys json.RawMessage `json:"cluster_keys,omitempty"`
	// RepoDigest is an analyze_repo stage's static digest of the repository (types.RepoDigest).
	RepoDigest json.RawMessage `json:"repo_digest,omitempty"`
	// TofuOutputs are a runner_lifecycle apply's OpenTofu outputs.
	TofuOutputs json.RawMessage `json:"tofu_outputs,omitempty"`
	// DayTwo is a bundled drift run's day-2 inspection: addon_status, security_report and
	// gitops_status, each present only when the inspection produced it.
	DayTwo json.RawMessage `json:"day_two,omitempty"`
	// EngineNeeded is the OpenTofu version a sandboxed stage resolved but does not have
	// (tofu.EngineNeededError). The container backend verifies it into the runner's engine cache
	// and restarts the stage with that version mounted read-only (sandbox.EngineCache).
	EngineNeeded string `json:"engine_needed,omitempty"`
	Error        string `json:"error,omitempty"`
}

// newStage marshals a payload into a sandbox.Stage for the container backend.
func newStage(kind sandbox.StageKind, payload any) (*sandbox.Stage, error) {
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal %s stage: %w", kind, err)
	}
	return &sandbox.Stage{Kind: kind, Payload: b}, nil
}

// buildDeployPayload projects DeployParams inputs into a serializable payload, blanking
// the git token (it crosses via env) and carrying the json:"-" fields explicitly.
func buildDeployPayload(vc *types.ProjectConfig, provider string, dryRun bool, planFile,
	templatesDir, categoriesDir, infracostToken string, override *verify.Override,
	compatOverride *compat.Override, stateConsoleURL, jobID string) stageDeployPayload {
	cfg := *vc // shallow copy — don't mutate the caller's config
	cfg.GitAccessToken = ""
	return stageDeployPayload{
		GitProviders:          vc.GitProviders,
		ProjectConfig:         &cfg,
		CloudAccountID:        vc.CloudAccountID,
		CloudResourceGroup:    vc.CloudResourceGroup,
		ConnectorCredentials:  vc.ConnectorCredentials,
		Provider:              provider,
		DryRun:                dryRun,
		PlanFile:              planFile,
		TemplatesDir:          templatesDir,
		CategoriesDir:         categoriesDir,
		InfracostToken:        infracostToken,
		VerifyOverride:        override,
		CompatOverride:        compatOverride,
		CostCeilingMonthlyUSD: costCeilingFromEnv(),
		SpendPolicy:           spendPolicyFromEnv(),
		StateConsoleURL:       stateConsoleURL,
		JobID:                 jobID,
	}
}

// costCeilingFromEnv parses the opt-in real-apply cost ceiling (monthly USD) from
// ALETHIA_COST_CEILING_MONTHLY_USD. Unset, empty, unparseable, or non-positive ⇒ 0
// (guard disabled). Read in the parent so it can be carried across the sandbox boundary.
func costCeilingFromEnv() float64 {
	raw := strings.TrimSpace(os.Getenv("ALETHIA_COST_CEILING_MONTHLY_USD"))
	if raw == "" {
		return 0
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil || v <= 0 {
		return 0
	}
	return v
}

// spendPolicyFromEnv parses the opt-in pre-apply spend policy (#2385) from the environment:
//
//   - ALETHIA_SPEND_HCLOUD_SERVER_TYPES — a comma-separated allowlist of Hetzner server types.
//     Entries are trimmed and lower-cased; empty entries are dropped. Unset or empty ⇒ no cap.
//   - ALETHIA_SPEND_REFUSE_PREPAID — 1/true/yes/on refuses prepaid Alibaba resources. Anything
//     else ⇒ off.
//   - ALETHIA_SPEND_CIVO_NODE_SIZES — a comma-separated allowlist of Civo node sizes, parsed like
//     the Hetzner list. Unset or empty ⇒ no cap.
//
// Read in the parent so it can be carried across the sandbox boundary.
func spendPolicyFromEnv() provisioner.SpendPolicy {
	var p provisioner.SpendPolicy
	for _, t := range strings.Split(os.Getenv("ALETHIA_SPEND_HCLOUD_SERVER_TYPES"), ",") {
		if t = strings.ToLower(strings.TrimSpace(t)); t != "" {
			p.HcloudServerTypes = append(p.HcloudServerTypes, t)
		}
	}
	for _, s := range strings.Split(os.Getenv("ALETHIA_SPEND_CIVO_NODE_SIZES"), ",") {
		if s = strings.ToLower(strings.TrimSpace(s)); s != "" {
			p.CivoNodeSizes = append(p.CivoNodeSizes, s)
		}
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("ALETHIA_SPEND_REFUSE_PREPAID"))) {
	case "1", "true", "yes", "on":
		p.RefusePrepaid = true
	}
	return p
}

// buildDestroyPayload projects DestroyParams inputs into a serializable payload, blanking the git
// token (it crosses via env) and carrying the json:"-" fields explicitly. The plan fields are set by
// the caller: DryRun/PlanOutFile for a destroy plan, PlanFile for a teardown bound to one.
func buildDestroyPayload(vc *types.ProjectConfig, provider, templatesDir, categoriesDir,
	stateConsoleURL, jobID string) stageDestroyPayload {
	cfg := *vc
	cfg.GitAccessToken = ""
	return stageDestroyPayload{
		ProjectConfig:        &cfg,
		CloudAccountID:       vc.CloudAccountID,
		CloudResourceGroup:   vc.CloudResourceGroup,
		ConnectorCredentials: vc.ConnectorCredentials,
		Provider:             provider,
		TemplatesDir:         templatesDir,
		CategoriesDir:        categoriesDir,
		StateConsoleURL:      stateConsoleURL,
		JobID:                jobID,
	}
}

// runDeployStage reconstructs DeployParams and runs RunDeployV2, writing result.json into
// workDir. Shared by the Passthrough closure and the container child. It runs it through
// RunDeployWithCapacityRetry, so a deploy that failed because the cloud had no capacity for the
// size is run once more where that is safe (#9543); the retry happens inside the stage, so it is
// under the same sandbox, state token and job deadline as the first attempt.
func runDeployStage(ctx context.Context, p stageDeployPayload, sec stageSecrets, workDir string, stdout, stderr io.Writer) error {
	vc := p.ProjectConfig
	vc.CloudAccountID = p.CloudAccountID
	vc.CloudResourceGroup = p.CloudResourceGroup
	vc.ConnectorCredentials = p.ConnectorCredentials
	vc.GitAccessToken = sec.GitToken
	vc.GitProviders = p.GitProviders

	result, err := provisioner.RunDeployWithCapacityRetry(ctx, provisioner.DeployParams{
		ProjectConfig:         vc,
		Provider:              p.Provider,
		DryRun:                p.DryRun,
		PlanFile:              p.PlanFile,
		TemplatesDir:          p.TemplatesDir,
		CategoriesDir:         p.CategoriesDir,
		InfracostToken:        p.InfracostToken,
		CostCeilingMonthlyUSD: p.CostCeilingMonthlyUSD,
		SpendPolicy:           p.SpendPolicy,
		GitAccessToken:        sec.GitToken,
		GitRepoTokens:         sec.GitTokens,
		StateBackend:          &cloud.HTTPBackendConfig{ConsoleURL: p.StateConsoleURL, JobID: p.JobID, Token: sec.StateToken},
		// Output-free kube-conn resolver for a namespace/vcluster placement on a cloud whose
		// ConfigureKubeconfig reads endpoint/CA from outputs (gcp/azure). Invoked only by the placement
		// mint path (mintClusterOutputs); never called on a dedicated deploy or for aws. Keeps the
		// gcp/azure auth SDKs in the runner, out of packages/core.
		KubeConn: newKubeConnResolver(),
		// Per-namespace tenant identity provisioner (live keyless IAM-write) for a namespace placement
		// on a cloud whose identity provisioning the runner performs (gcp Workload Identity today).
		// Invoked only by provisionAndBindNamespaceIdentity; never for aws/dedicated.
		NamespaceIdentity: newNamespaceIdentityProvisioner(),
		// hetzner-talos placement kubeconfig minter (#1389): mints a fresh kubeconfig from the Fabric's
		// persisted talosconfig via the Talos machine API. nil unless this is a hetzner placement carrying
		// a fetched talosconfig; invoked only by the hetzner branch of mintClusterOutputs.
		TalosKubeconfig: newTalosKubeconfigMinter(sec.TalosConfig),
		// Dedicated hetzner: mint the admin kubeconfig from the state's talosconfig output before each
		// post-apply step, instead of holding the one certificate the apply stored (#5330).
		TalosMint: mintFromTalosconfig,
		// Record the provisioning phase under the workdir so the runner can tell an
		// interrupted apply (orphan risk) from a pre-apply cancel. Shared by the
		// Passthrough (same process) and container child (RW-mounted workdir) paths.
		PhaseFile:      deployPhaseFile(workDir),
		Phase:          phaseHook(stdout),
		ApplyProgress:  applyHook(stdout),
		Stdout:         stdout,
		Stderr:         stderr,
		VerifyOverride: p.VerifyOverride,
		CompatOverride: p.CompatOverride,
		// Add-on secret-knob values (W4.5 #640) — sourced from stageSecrets (parent scope
		// or the allowlisted child env), never from the persisted payload.
		AddOnSecretValues: sec.AddonSecrets,
		// The in-cluster ArgoCD git credential refresher's binding (#9423); nil when none was registered.
		GitRefresher:     p.GitRefresher,
		GitRefresherHold: p.GitRefresherHold,
	})
	res := stageResult{}
	if result != nil {
		res.PlanResult, _ = json.Marshal(result)
	}
	return writeStageResult(workDir, res, err)
}

// runDestroyStage reconstructs DestroyParams and runs RunDestroy, or RunDestroyPlan when the payload
// is a destroy-mode plan (DryRun), writing the plan JSON into result.json for the parent.
func runDestroyStage(ctx context.Context, p stageDestroyPayload, sec stageSecrets, workDir string, stdout, stderr io.Writer) error {
	vc := p.ProjectConfig
	vc.CloudAccountID = p.CloudAccountID
	vc.CloudResourceGroup = p.CloudResourceGroup
	vc.ConnectorCredentials = p.ConnectorCredentials

	if p.DryRun {
		return runDestroyPlanStage(ctx, p, sec, workDir, stdout, stderr)
	}

	err := provisioner.RunDestroy(ctx, provisioner.DestroyParams{
		PlanFile:      p.PlanFile,
		ProjectConfig: vc,
		Provider:      p.Provider,
		TemplatesDir:  p.TemplatesDir,
		CategoriesDir: p.CategoriesDir,
		StateBackend:  &cloud.HTTPBackendConfig{ConsoleURL: p.StateConsoleURL, JobID: p.JobID, Token: sec.StateToken},
		Phase:         phaseHook(stdout),
		ApplyProgress: applyHook(stdout),
		Stdout:        stdout,
		Stderr:        stderr,
		// Output-free host-conn resolver for a vcluster/namespace teardown (mirrors the deploy path);
		// only the placement destroy paths invoke it, and never for aws/dedicated.
		KubeConn: newKubeConnResolver(),
		// Per-namespace tenant identity DEPROVISIONER (#2016). Without it a namespace teardown deletes
		// the namespace but leaves the tenant's cloud IAM principal live — the leak that made the
		// namespace destroy path a security defect rather than a tidiness one.
		NamespaceIdentity: newNamespaceIdentityDeprovisioner(),
		// hetzner-talos placement kubeconfig minter: a hetzner namespace teardown has no cloud API to
		// re-mint kube access from, so it needs the same persisted-talosconfig path the deploy used.
		TalosKubeconfig: newTalosKubeconfigMinter(sec.TalosConfig),
		// Dedicated hetzner: the load-balancer release mints from the state's talosconfig, so an
		// expired stored certificate can no longer leave hcloud load balancers billing (#5330).
		TalosMint: mintFromTalosconfig,
	})
	return writeStageResult(workDir, stageResult{}, err)
}

// runDestroyPlanStage runs RunDestroyPlan for a destroy-mode PLAN job. The saved plan file lands at
// p.PlanOutFile and the plan JSON in result.json's PlanResult, the shape the apply plan's stage
// writes, so the parent reads both the same way. A plan JSON that cannot be re-encoded fails the
// stage: a destroy plan with no readable changes is not one anyone can review.
func runDestroyPlanStage(ctx context.Context, p stageDestroyPayload, sec stageSecrets, workDir string, stdout, stderr io.Writer) error {
	plan, err := provisioner.RunDestroyPlan(ctx, provisioner.DestroyParams{
		DryRun:        true,
		PlanOutFile:   p.PlanOutFile,
		ProjectConfig: p.ProjectConfig,
		Provider:      p.Provider,
		TemplatesDir:  p.TemplatesDir,
		CategoriesDir: p.CategoriesDir,
		StateBackend:  &cloud.HTTPBackendConfig{ConsoleURL: p.StateConsoleURL, JobID: p.JobID, Token: sec.StateToken},
		Phase:         phaseHook(stdout),
		Stdout:        stdout,
		Stderr:        stderr,
	})
	if err != nil {
		return writeStageResult(workDir, stageResult{}, err)
	}
	var planJSON map[string]interface{}
	raw, err := json.Marshal(plan)
	if err == nil {
		err = json.Unmarshal(raw, &planJSON)
	}
	if err != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("encode the destroy plan: %w", err))
	}
	// The saved plan crosses back inside result.json, as the apply plan's PlanFileBytes do, so the
	// parent never opens a path the (for BYO IaC, untrusted) stage could have pointed elsewhere.
	planBytes, err := os.ReadFile(p.PlanOutFile)
	if err != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("read the saved destroy plan: %w", err))
	}
	_ = os.Remove(p.PlanOutFile)
	res := stageResult{}
	res.PlanResult, _ = json.Marshal(provisioner.PlanResult{PlanJSON: planJSON, PlanFileBytes: planBytes})
	return writeStageResult(workDir, res, nil)
}

// buildDriftPayload projects a BYO drift run into a serializable payload (the git/state
// tokens cross via the child env, not here).
func buildDriftPayload(vc *types.ProjectConfig, provider, templatesDir, categoriesDir,
	stateConsoleURL, jobID string) stageDriftPayload {
	cfg := *vc // shallow copy — don't mutate the caller's config
	cfg.GitAccessToken = ""
	return stageDriftPayload{
		GitProviders:       vc.GitProviders,
		ProjectConfig:      &cfg,
		CloudAccountID:     vc.CloudAccountID,
		CloudResourceGroup: vc.CloudResourceGroup,
		Provider:           provider,
		TemplatesDir:       templatesDir,
		CategoriesDir:      categoriesDir,
		StateConsoleURL:    stateConsoleURL,
		JobID:              jobID,
	}
}

// runIacScanStage runs the bring-your-own IaC safety scan over the (already cloned +
// pinned) local module dir and writes an IacScanReport to result.json. Shared by the
// Passthrough closure and the container child — it holds NO secrets. It runs the
// parse-only iacsafety gate first (never evaluates HCL); only if that gate passes does it
// run `tofu init -backend=false` + `tofu validate` (which executes provider plugins) — a
// module the static gate rejected (remote sources / provisioners / unallowlisted provider)
// is NEVER handed to `tofu init`.
func runIacScanStage(ctx context.Context, p stageIacScanPayload, workDir string, stdout, stderr io.Writer) error {
	fmt.Fprintf(stdout, "Running BYO IaC static gate over %s\n", p.ModuleDir)
	rep, err := iacsafety.Scan(p.ModuleDir, iacsafety.AllowlistFromEnv())
	if err != nil {
		// A scan-setup failure is a stage error (the report couldn't be produced).
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("BYO IaC static scan failed: %w", err))
	}

	report := types.IacScanReport{
		OK:        rep.OK,
		Validated: false,
		Findings:  toIacFindings(rep.Findings),
		Providers: nonNilStrings(rep.Providers),
		Modules:   nonNilStrings(rep.Modules),
		Resources: toIacResources(rep.Resources),
		Outputs:   nonNilStrings(rep.Outputs),
		CommitSHA: p.CommitSHA,
	}
	// The engine half of the gate (IAC-P2d): a module no OpenTofu release can run — an
	// unsatisfiable required_version, a malformed .opentofu-version, a denied release — fails here,
	// at scan time, with the fix, and never reaches a plan.
	if catalog, cerr := engineCatalog(); cerr != nil {
		return writeStageResult(workDir, stageResult{}, cerr)
	} else if engineFindings := tofu.CheckModuleEngine(p.ModuleDir, catalog); len(engineFindings) > 0 {
		report.Findings = append(report.Findings, engineFindings...)
		report.OK = false
	}

	fmt.Fprintf(stdout, "Static gate: ok=%v (providers=%v, %d module(s), %d resource(s), %d output(s), %d finding(s))\n",
		report.OK, report.Providers, len(report.Modules), len(report.Resources), len(report.Outputs), len(report.Findings))

	// Only run tofu (which executes provider plugins) on a module the static gate cleared.
	if report.OK {
		if verr := runIacTofuValidate(ctx, p, stdout, stderr); verr != nil {
			// `tofu validate` failing is a finding (bad config), not a stage error — the
			// scan still produced a report. It flips OK=false so provisioning stays blocked.
			report.Validated = false
			report.OK = false
			report.Findings = append(report.Findings, types.IacScanFinding{
				Severity: iacsafety.SeverityError,
				Rule:     "tofu-validate",
				File:     ".",
				Detail:   verr.Error(),
			})
			fmt.Fprintf(stderr, "tofu validate reported errors: %v\n", verr)
		} else {
			report.Validated = true
			fmt.Fprintln(stdout, "tofu validate: OK")
		}
	}

	rb, mErr := json.Marshal(report)
	if mErr != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("marshal iac scan report: %w", mErr))
	}
	return writeStageResult(workDir, stageResult{IacReport: rb}, nil)
}

// runIacTofuValidate runs `tofu init -backend=false` + `tofu validate` in the module dir.
// It carries no state backend and no cloud creds — it only resolves provider schemas to
// validate the configuration. Returns an error describing the first validate failure.
func runIacTofuValidate(ctx context.Context, p stageIacScanPayload, stdout, stderr io.Writer) error {
	catalog, err := engineCatalog()
	if err != nil {
		return err
	}
	// No environment: the scan validates with the engine the module itself resolves to (its
	// .opentofu-version or required_version), else the default.
	res, err := tofu.Resolve(tofu.ResolveInput{ModuleDir: p.ModuleDir, DisplayDir: ".", Catalog: catalog, Now: time.Now()})
	if err != nil {
		return fmt.Errorf("tofu setup: %w", err)
	}
	tf, err := tofu.NewTofuCLIResolved(ctx, res, p.ModuleDir, stdout, stderr)
	if err != nil {
		return fmt.Errorf("tofu setup: %w", err)
	}
	if err := tf.InitNoBackend(ctx); err != nil {
		return fmt.Errorf("tofu init -backend=false: %w", err)
	}
	out, err := tf.Validate(ctx)
	if err != nil {
		return fmt.Errorf("tofu validate: %w", err)
	}
	if out != nil && !out.Valid {
		var b strings.Builder
		for _, d := range out.Diagnostics {
			if b.Len() > 0 {
				b.WriteString("; ")
			}
			fmt.Fprintf(&b, "%s: %s", d.Severity, d.Summary)
		}
		return fmt.Errorf("%s", b.String())
	}
	return nil
}

// engineCatalog loads the opentofu engine catalog from the embedded compat matrix.
func engineCatalog() (compat.EngineCatalog, error) {
	m, err := compat.Load()
	if err != nil {
		return compat.EngineCatalog{}, fmt.Errorf("loading the OpenTofu engine catalog: %w", err)
	}
	return m.OpenTofu()
}

// runDriftStage runs a refresh-only BYO drift detection and writes the drift Posture to
// result.json. Shared by the Passthrough closure and the container child. It returns ONLY
// the posture — the sensitive tofu outputs stay inside the sandbox and are discarded (a
// customer's own module has no Alethia-managed ArgoCD/add-on surface to inspect).
func runDriftStage(ctx context.Context, p stageDriftPayload, sec stageSecrets, workDir string, stdout, stderr io.Writer) error {
	vc := p.ProjectConfig
	vc.CloudAccountID = p.CloudAccountID
	vc.CloudResourceGroup = p.CloudResourceGroup
	vc.GitAccessToken = sec.GitToken
	vc.GitProviders = p.GitProviders
	if p.ConnectorCredentials != nil {
		vc.ConnectorCredentials = p.ConnectorCredentials
	}

	params := provisioner.DriftParams{
		ProjectConfig:  vc,
		Provider:       p.Provider,
		TemplatesDir:   p.TemplatesDir,
		CategoriesDir:  p.CategoriesDir,
		StateBackend:   &cloud.HTTPBackendConfig{ConsoleURL: p.StateConsoleURL, JobID: p.JobID, Token: sec.StateToken},
		GitAccessToken: sec.GitToken,
		Phase:          phaseHook(stdout),
		Stdout:         stdout,
		Stderr:         stderr,
	}
	if p.Bundled {
		// Maintainer ruling 2026-09-30: an AWS Load Balancer Controller security-group rule that
		// traces to a TargetGroupBinding existing in the cluster is kubernetes_owned, not drift.
		// Only the cluster can say whether the binding exists. Nil for other providers.
		params.ClusterEvidence = provisioner.ClusterEvidenceReader(vc, p.Provider, stdout)
	}
	posture, outputs, err := provisioner.RunDriftDetection(ctx, params)
	res := stageResult{}
	if posture != nil {
		res.DriftPosture, _ = json.Marshal(posture)
	}
	if err != nil || !p.Bundled {
		return writeStageResult(workDir, res, err)
	}

	// Day-2 continuous refresh (best-effort): while the stage has the cluster's creds, read the live
	// ArgoCD add-on health, the Trivy security posture and the GitOps status. The workspace outputs
	// it needs (alibaba's `kubeconfig`, hetzner's `talosconfig` — #5330) stay in this stage.
	addonStatus, security, gitops := provisioner.InspectCluster(ctx, vc, p.Provider, outputs, mintFromTalosconfig, stdout, stderr)
	dayTwo := map[string]any{}
	if len(addonStatus) > 0 {
		dayTwo["addon_status"] = addonStatus
	}
	if security != nil {
		dayTwo["security_report"] = security
	}
	if gitops != nil {
		dayTwo["gitops_status"] = gitops
	}
	if len(dayTwo) > 0 {
		res.DayTwo, _ = json.Marshal(dayTwo)
	}
	return writeStageResult(workDir, res, nil)
}

// toIacFindings converts iacsafety findings to the console-contract IacScanFinding shape.
// Always returns a non-nil slice so the report's `findings` serializes as [] not null.
func toIacFindings(in []iacsafety.Finding) []types.IacScanFinding {
	out := make([]types.IacScanFinding, 0, len(in))
	for _, f := range in {
		out = append(out, types.IacScanFinding{
			Severity: f.Severity,
			Rule:     f.Rule,
			File:     f.File,
			Line:     f.Line,
			Detail:   f.Detail,
		})
	}
	return out
}

// toIacResources converts the static gate's declared resource inventory to the
// console-contract IacResource shape, stamping each with its Terraform address (the key
// cost / drift / verify all join on). Always non-nil so `resources` serializes as [].
func toIacResources(in []iacsafety.Resource) []types.IacResource {
	out := make([]types.IacResource, 0, len(in))
	for _, r := range in {
		out = append(out, types.IacResource{
			Address: r.Address(),
			Type:    r.Type,
			Name:    r.Name,
			Module:  r.Module,
		})
	}
	return out
}

// nonNilStrings returns s, or an empty (non-nil) slice, so JSON serializes [] not null.
func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// writeStageResult writes result.json (with Error set on failure) and returns stageErr so
// both the closure and the child signal failure consistently.
func writeStageResult(workDir string, res stageResult, stageErr error) error {
	if stageErr != nil {
		res.Error = stageErr.Error()
		var need *tofu.EngineNeededError
		if errors.As(stageErr, &need) {
			res.EngineNeeded = need.Version
		}
	}
	b, _ := json.Marshal(res)
	if werr := os.WriteFile(filepath.Join(workDir, "result.json"), b, 0o600); werr != nil {
		if stageErr != nil {
			return stageErr
		}
		return fmt.Errorf("write result.json: %w", werr)
	}
	return stageErr
}

// readStageResultFile returns the bytes of workDir/result.json, the file the stage writes for the
// parent. The stage may run in a container that shares workDir, so the parent reads the file only
// when it is a regular file at that name: a symbolic link (or anything else) there is refused rather
// than followed. The name is checked with Lstat before opening and the opened file is checked to be
// that same file afterwards, so a link swapped in between the two is refused too.
func readStageResultFile(workDir string) ([]byte, error) {
	path := filepath.Join(workDir, "result.json")
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, fmt.Errorf("stage result %s is not a regular file (mode %s); refusing to read it", path, before.Mode().Type())
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(before, opened) {
		return nil, fmt.Errorf("stage result %s changed while it was being opened; refusing to read it", path)
	}
	return io.ReadAll(f)
}

// readPlanResult decodes result.json's PlanResult (nil if absent). The parent calls it
// after the sandbox runs, regardless of backend.
func readPlanResult(workDir string) (*provisioner.PlanResult, error) {
	b, err := readStageResultFile(workDir)
	if err != nil {
		return nil, err
	}
	var r stageResult
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	if len(r.PlanResult) == 0 {
		return nil, nil
	}
	var pr provisioner.PlanResult
	if err := json.Unmarshal(r.PlanResult, &pr); err != nil {
		return nil, err
	}
	return &pr, nil
}

// readVerifyReport decodes result.json's VerifyReport (chart_scan).
func readVerifyReport(workDir string) (*verify.Report, error) {
	b, err := readStageResultFile(workDir)
	if err != nil {
		return nil, err
	}
	var r stageResult
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	if len(r.VerifyReport) == 0 {
		return nil, nil
	}
	var rep verify.Report
	if err := json.Unmarshal(r.VerifyReport, &rep); err != nil {
		return nil, err
	}
	return &rep, nil
}

// readChartWorkloads decodes result.json's ChartWorkloads (chart_scan describe output). Returns a
// nil slice when the stage emitted none (an older runner, or a chart with no described workloads).
func readChartWorkloads(workDir string) ([]types.ChartWorkload, error) {
	b, err := readStageResultFile(workDir)
	if err != nil {
		return nil, err
	}
	var r stageResult
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	if len(r.ChartWorkloads) == 0 {
		return nil, nil
	}
	var wl []types.ChartWorkload
	if err := json.Unmarshal(r.ChartWorkloads, &wl); err != nil {
		return nil, err
	}
	return wl, nil
}

// readIacScanReport decodes result.json's IacReport (BYO IaC scan).
func readIacScanReport(workDir string) (*types.IacScanReport, error) {
	b, err := readStageResultFile(workDir)
	if err != nil {
		return nil, err
	}
	var r stageResult
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	if len(r.IacReport) == 0 {
		return nil, nil
	}
	var rep types.IacScanReport
	if err := json.Unmarshal(r.IacReport, &rep); err != nil {
		return nil, err
	}
	return &rep, nil
}

// readDriftPosture decodes result.json's DriftPosture (BYO drift).
func readDriftPosture(workDir string) (*drift.Posture, error) {
	b, err := readStageResultFile(workDir)
	if err != nil {
		return nil, err
	}
	var r stageResult
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	if len(r.DriftPosture) == 0 {
		return nil, nil
	}
	var p drift.Posture
	if err := json.Unmarshal(r.DriftPosture, &p); err != nil {
		return nil, err
	}
	return &p, nil
}
