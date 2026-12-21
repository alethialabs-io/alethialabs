// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/git"
)

// TestStageEgressEnv pins what a proxied stage tells its tools: the loopback proxy for every
// scheme, nothing but loopback direct, the repository rule's proxied mode, and no instance-metadata
// lookups by the AWS SDK or the OpenTofu aws provider (the proxy refuses them anyway; this makes a
// missing credential an error instead of a refused fallback).
func TestStageEgressEnv(t *testing.T) {
	env := stageEgressEnv()
	for k, want := range map[string]string{
		"HTTPS_PROXY": "http://127.0.0.1:3128", "https_proxy": "http://127.0.0.1:3128",
		"HTTP_PROXY": "http://127.0.0.1:3128", "NO_PROXY": "localhost,127.0.0.1",
		git.EgressProxiedEnv: "1", "AWS_EC2_METADATA_DISABLED": "true",
	} {
		if env[k] != want {
			t.Errorf("%s = %q, want %q", k, env[k], want)
		}
	}
}
