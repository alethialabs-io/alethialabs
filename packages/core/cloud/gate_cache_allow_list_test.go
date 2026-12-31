// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// withCacheAllowList returns the realistic config carrying one cache with the given allowed CIDRs.
func withCacheAllowList(cidrs []string) *types.ProjectConfig {
	c := realisticConfig()
	c.Caches = []types.ProjectCacheConfig{{Name: "sessions", AllowedCidrBlocks: cidrs}}
	return c
}

// TestCacheAllowListRefusedWhereNothingCarriesIt pins both directions on every cloud (ledger D9): an
// allow-list is refused with the cloud's reason where no template variable carries it, and accepted
// (and emitted) where one does. An empty list is accepted everywhere. Before the gate Google Cloud,
// Azure and Hetzner accepted the list and built the cache without it.
func TestCacheAllowListRefusedWhereNothingCarriesIt(t *testing.T) {
	carriers := map[string]string{"aws": "redis_allowed_cidr_blocks", "alibaba": "kvstore_security_ips"}
	for _, cloudName := range allGateClouds {
		t.Run(cloudName, func(t *testing.T) {
			p, err := NewCloudProvider(cloudName)
			if err != nil {
				t.Fatalf("NewCloudProvider(%q): %v", cloudName, err)
			}
			if err := p.ValidateConfig(withCacheAllowList(nil)); err != nil {
				t.Errorf("%s refused a cache with no allow-list: %v", cloudName, err)
			}
			cfg := withCacheAllowList([]string{"10.20.0.0/16"})
			err = p.ValidateConfig(cfg)
			if tfvar, carried := carriers[cloudName]; carried {
				if err != nil {
					t.Fatalf("%s refused an allow-list it carries: %v", cloudName, err)
				}
				if got := p.ProviderTfvars(cfg)[tfvar]; got == nil {
					t.Errorf("%s accepted the allow-list but %s is not emitted", cloudName, tfvar)
				}
				return
			}
			if cloudName == "civo" {
				// Civo builds no cache at all (the console does not offer the kind there), so a
				// cache's allow-list is not this gate's question on it.
				return
			}
			if err == nil {
				t.Fatalf("%s accepted a cache allow-list that nothing on it carries", cloudName)
			}
			for _, want := range []string{`cache "sessions"'s allowed_cidr_blocks`, "10.20.0.0/16", cacheAllowListRefusals[cloudName]} {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("refusal %q does not say %q", err, want)
				}
			}
		})
	}
}

// TestCacheAllowListRefusalsCoverTheRecordedExclusions holds the gate to the carriage ledger: every
// cloud infra/config-carriage-exclusions.yaml records as unable to carry caches.allowed_cidr_blocks
// must be refused here, so a recorded exclusion can never again be a field the deploy silently drops.
func TestCacheAllowListRefusalsCoverTheRecordedExclusions(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	src, err := os.ReadFile(filepath.Join(root, "infra/config-carriage-exclusions.yaml"))
	if err != nil {
		t.Fatalf("read the carriage exclusions: %v", err)
	}
	entries := regexp.MustCompile(`(?m)^\s*- field: caches\.allowed_cidr_blocks\s*\n\s*cloud: ([a-z]+)`).FindAllSubmatch(src, -1)
	if len(entries) == 0 {
		t.Fatal("no caches.allowed_cidr_blocks exclusion found — the matcher went blind or the entries moved")
	}
	for _, m := range entries {
		cloudName := string(m[1])
		if _, refused := cacheAllowListRefusals[cloudName]; !refused {
			t.Errorf("%s records caches.allowed_cidr_blocks as not carried, but the gate does not refuse it there", cloudName)
		}
	}
}
