// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// awsCredentialsFileName is the shared-credentials file a self-operated runner's stage reads its
// AWS credentials from (AWS_SHARED_CREDENTIALS_FILE), under the job's workdir.
const awsCredentialsFileName = "aws-credentials"

// selfAWSCredentials hands a self-operated runner's AWS credentials to its stage as a file.
//
// A self-operated runner works with credentials in its environment: the operator's own keys, or the
// short-lived session it assumed into the environment's role (agent.AssumeRole). Static keys never
// cross into a job container as environment variables (assertNoSecrets), so without this the stage
// had no AWS credentials at all, and the SDK and the OpenTofu aws provider fell back to the instance
// metadata service — which a per-job-egress stage cannot reach and no stage should use. On a
// self-operated runner those credentials are the operator's to give to the operator's own jobs, so
// they reach the stage as a 0600 shared-credentials file in the job's workdir, under the profile the
// stage uses. A managed runner never does this: its credentials reach the stage as a web-identity
// profile file (AWS_CONFIG_FILE), and static keys there stay refused.
//
// It returns the env entries to add to the stage, or none when there is nothing to hand over.
func selfAWSCredentials(operator string, parentEnv []string, workDir string) ([]string, error) {
	if operator != "self" {
		return nil, nil
	}
	get := func(key string) string {
		p := key + "="
		for _, kv := range parentEnv {
			if strings.HasPrefix(kv, p) {
				return kv[len(p):]
			}
		}
		return ""
	}
	id, secret := get("AWS_ACCESS_KEY_ID"), get("AWS_SECRET_ACCESS_KEY")
	if id == "" || secret == "" {
		return nil, nil
	}
	profile := get("AWS_PROFILE")
	if profile == "" {
		profile = "default"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "[%s]\naws_access_key_id = %s\naws_secret_access_key = %s\n", profile, id, secret)
	if token := get("AWS_SESSION_TOKEN"); token != "" {
		fmt.Fprintf(&b, "aws_session_token = %s\n", token)
	}
	path := filepath.Join(workDir, awsCredentialsFileName)
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		return nil, fmt.Errorf("write the stage's AWS credentials file: %w", err)
	}
	return []string{"AWS_SHARED_CREDENTIALS_FILE=" + path}, nil
}
