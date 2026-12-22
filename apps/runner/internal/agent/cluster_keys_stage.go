// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"encoding/json"
	"io"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The cluster_keys stage (#9522) reads a cluster's ServiceAccount issuer and public keys for the GitOps
// credential binding of a bring-your-own IaC deploy. A BYO deploy stage runs the customer's OpenTofu
// module, so what that stage reports about the cluster is not where the binding's keys come from:
// they are read here instead, in a stage of their own — a fresh work directory and, on the container
// backend, a fresh container — that runs no customer code and reaches the cluster by name through the
// cloud API (provisioner.ReadClusterServiceAccountKeysByName). It carries no git, state or add-on
// secret: only the job's cloud credentials, which the backend hands every stage.

// stageClusterKeysPayload names the cluster whose keys the stage reads.
type stageClusterKeysPayload struct {
	ProjectConfig  *types.ProjectConfig `json:"project_config"`
	CloudAccountID string               `json:"cloud_account_id"`
	// CloudResourceGroup: see stageDeployPayload.
	CloudResourceGroup string `json:"cloud_resource_group,omitempty"`
	Provider           string `json:"provider"`
	ClusterName        string `json:"cluster_name"`
	JobID              string `json:"job_id"`
}

// stageClusterKeys is what the stage hands back in result.json.
type stageClusterKeys struct {
	Issuer string          `json:"issuer"`
	JWKS   json.RawMessage `json:"jwks"`
}

// buildClusterKeysPayload projects the deploy's config into the cluster_keys payload, blanking the git
// token (this stage needs none) and carrying the json:"-" account id explicitly.
func buildClusterKeysPayload(vc *types.ProjectConfig, provider, clusterName, jobID string) stageClusterKeysPayload {
	cfg := *vc
	cfg.GitAccessToken = ""
	cfg.ConnectorCredentials = nil
	return stageClusterKeysPayload{
		ProjectConfig:      &cfg,
		CloudAccountID:     vc.CloudAccountID,
		CloudResourceGroup: vc.CloudResourceGroup,
		Provider:           provider,
		ClusterName:        clusterName,
		JobID:              jobID,
	}
}

// readClusterKeysByName is the core read the stage runs. A var so a test drives the stage without a
// cloud.
var readClusterKeysByName = provisioner.ReadClusterServiceAccountKeysByName

// runClusterKeysStage reads the named cluster's ServiceAccount issuer and keys and writes them to
// result.json in workDir. Shared by the Passthrough closure and the container child.
func runClusterKeysStage(ctx context.Context, p stageClusterKeysPayload, workDir string, stdout, stderr io.Writer) error {
	vc := p.ProjectConfig
	if vc == nil {
		vc = &types.ProjectConfig{}
	}
	vc.CloudAccountID = p.CloudAccountID
	vc.CloudResourceGroup = p.CloudResourceGroup
	issuer, jwks, err := readClusterKeysByName(ctx, provisioner.ClusterKeysParams{
		ProjectConfig: vc,
		Provider:      p.Provider,
		ClusterName:   p.ClusterName,
		KubeConn:      newKubeConnResolver(),
		Stdout:        stdout,
	})
	res := stageResult{}
	if err == nil {
		res.ClusterKeys, _ = json.Marshal(stageClusterKeys{Issuer: issuer, JWKS: jwks})
	}
	return writeStageResult(workDir, res, err)
}

// readClusterKeysResult decodes result.json's ClusterKeys (nil if absent).
func readClusterKeysResult(workDir string) (*stageClusterKeys, error) {
	b, err := readStageResultFile(workDir)
	if err != nil {
		return nil, err
	}
	var r stageResult
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	if len(r.ClusterKeys) == 0 {
		return nil, nil
	}
	var k stageClusterKeys
	if err := json.Unmarshal(r.ClusterKeys, &k); err != nil {
		return nil, err
	}
	return &k, nil
}
