// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// withData returns the realistic config carrying the given database and cache names.
func withData(databases, caches []string) *types.ProjectConfig {
	c := realisticConfig()
	for _, n := range databases {
		c.Databases = append(c.Databases, types.ProjectDatabaseConfig{Name: n})
	}
	for _, n := range caches {
		c.Caches = append(c.Caches, types.ProjectCacheConfig{Name: n})
	}
	return c
}

// TestSingleDataServicesRefusesASecondOneWhereOnlyTheFirstIsBuilt pins both directions on every
// cloud: one database and one cache are always accepted; a second of either is refused on the
// clouds whose template reads only index 0, and accepted on Hetzner, which builds each one.
func TestSingleDataServicesRefusesASecondOneWhereOnlyTheFirstIsBuilt(t *testing.T) {
	cases := []struct {
		name      string
		databases []string
		caches    []string
		want      string // "" = accepted on every cloud; otherwise the refusal names this
	}{
		{name: "one of each", databases: []string{"orders"}, caches: []string{"sessions"}},
		{name: "none", databases: nil, caches: nil},
		{name: "two databases", databases: []string{"orders", "billing"}, want: "one database per environment"},
		{name: "two caches", caches: []string{"sessions", "rate"}, want: "one cache per environment"},
	}
	for _, cloudName := range []string{"aws", "azure", "gcp", "alibaba", "hetzner"} {
		limited := slices.Contains(SingleInstanceDataClouds, cloudName)
		for _, tc := range cases {
			t.Run(cloudName+"/"+tc.name, func(t *testing.T) {
				p, err := NewCloudProvider(cloudName)
				if err != nil {
					t.Fatalf("NewCloudProvider(%q): %v", cloudName, err)
				}
				err = p.ValidateConfig(withData(tc.databases, tc.caches))
				if tc.want == "" || !limited {
					if err != nil {
						t.Fatalf("%s refused %s: %v", cloudName, tc.name, err)
					}
					return
				}
				if err == nil {
					t.Fatalf("%s accepted %s, but builds only the first", cloudName, tc.name)
				}
				if !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), cloudDisplayName[cloudName]) {
					t.Errorf("refusal %q does not say %q for %s", err, tc.want, cloudDisplayName[cloudName])
				}
			})
		}
	}
}

// TestSingleInstanceDataCloudsMatchTheTemplates fails when a cloud leaves the list while its
// provider still reads only the first database or cache, or joins it without doing so.
func TestSingleInstanceDataCloudsMatchTheTemplates(t *testing.T) {
	indexZero := regexp.MustCompile(`config\.(Databases|Caches)\[0\]`)
	for _, cloudName := range []string{"aws", "azure", "gcp", "alibaba", "hetzner"} {
		src, err := os.ReadFile(cloudName + "_provider.go")
		if err != nil {
			t.Fatalf("read %s provider: %v", cloudName, err)
		}
		readsOnlyFirst := indexZero.Match(src)
		if readsOnlyFirst != slices.Contains(SingleInstanceDataClouds, cloudName) {
			t.Errorf("%s: provider reads only index 0 = %v, but SingleInstanceDataClouds says %v",
				cloudName, readsOnlyFirst, !readsOnlyFirst)
		}
	}
}

// TestSingleInstanceDataCloudsMirror holds the console's copy of the list to this one, so the board
// and the deploy refuse the same designs.
func TestSingleInstanceDataCloudsMirror(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	src, err := os.ReadFile(filepath.Join(root, "apps/console/lib/cloud-providers/data-service-limits.ts"))
	if err != nil {
		t.Fatalf("read the console mirror: %v", err)
	}
	m := regexp.MustCompile(`SINGLE_INSTANCE_DATA_CLOUDS = \[([^\]]*)\]`).FindSubmatch(src)
	if m == nil {
		t.Fatal("SINGLE_INSTANCE_DATA_CLOUDS not found in the console mirror")
	}
	var ts []string
	for _, q := range regexp.MustCompile(`"([a-z]+)"`).FindAllSubmatch(m[1], -1) {
		ts = append(ts, string(q[1]))
	}
	if !slices.Equal(ts, SingleInstanceDataClouds) {
		t.Errorf("console lists %v, core lists %v", ts, SingleInstanceDataClouds)
	}
}
