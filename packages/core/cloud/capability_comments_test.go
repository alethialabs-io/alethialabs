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

// Ledger D14: two console comments described capabilities the code does not have. A comment is read
// exactly when someone decides whether to widen the thing it describes, and no type or test catches a
// wrong one, so these tests hold each comment to the behaviour it describes. They read the comment as
// text, and their boundary is stated in each: they check that the named clouds and kinds agree with
// the code, not that the prose is otherwise well written.

// TestCapacityTypeCommentNamesTheCloudsThatTakeSpot holds the comment on the console's
// node_capacity_type enum to validateCapacityType: every cloud whose ValidateConfig accepts `spot`
// (on a standard cluster) must be named in it, every cloud that refuses it must be named as refusing,
// and it must not say spot is AWS-only (the claim it made from #5266 until this test).
func TestCapacityTypeCommentNamesTheCloudsThatTakeSpot(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	src, err := os.ReadFile(filepath.Join(root, "apps/console/lib/db/schema/enums.ts"))
	if err != nil {
		t.Fatalf("read enums.ts: %v", err)
	}
	m := regexp.MustCompile(`((?:// [^\n]*\n)+)export const nodeCapacityType`).FindSubmatch(src)
	if m == nil {
		t.Fatal("the comment above nodeCapacityType was not found")
	}
	comment := strings.ToLower(string(m[1]))
	if strings.Contains(comment, "only aws") {
		t.Errorf("the nodeCapacityType comment says spot is AWS-only:\n%s", m[1])
	}
	refusing := comment
	if i := strings.Index(comment, "refuses"); i >= 0 {
		refusing = comment[i:]
	} else {
		t.Fatalf("the nodeCapacityType comment no longer names the clouds that refuse spot:\n%s", m[1])
	}
	for _, cloudName := range allGateClouds {
		p, err := NewCloudProvider(cloudName)
		if err != nil {
			t.Fatalf("NewCloudProvider(%q): %v", cloudName, err)
		}
		cfg := realisticConfig()
		cfg.Cluster.CapacityType = types.NodeCapacityTypeSpot
		accepts := p.ValidateConfig(cfg) == nil
		switch {
		case accepts && !strings.Contains(comment, cloudName):
			t.Errorf("%s accepts spot, but the nodeCapacityType comment does not name it", cloudName)
		case accepts && strings.Contains(refusing, cloudName):
			t.Errorf("%s accepts spot, but the nodeCapacityType comment names it as refusing", cloudName)
		case !accepts && !strings.Contains(refusing, cloudName):
			t.Errorf("%s refuses spot, but the nodeCapacityType comment does not name it as refusing", cloudName)
		}
	}
}

// TestHetznerServicesHeaderDoesNotRefuseAKindItMaps holds the header of the console's Hetzner
// service mapping to the mapping itself: a kind the file maps onto a chart must not be described as
// one Hetzner refuses (the header said so of nosql after ScyllaDB took it). Boundary: it checks the
// kinds listed in the file's own HETZNER_SUPPORTED_DATA_KINDS against a "<kind> … refuses" phrase in
// the header; any other wording of a refusal is not read.
func TestHetznerServicesHeaderDoesNotRefuseAKindItMaps(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	src, err := os.ReadFile(filepath.Join(root, "apps/console/lib/cloud-providers/hetzner-services.ts"))
	if err != nil {
		t.Fatalf("read hetzner-services.ts: %v", err)
	}
	header := regexp.MustCompile(`(?s)^.*?\*/`).Find(src)
	if header == nil {
		t.Fatal("the header comment of hetzner-services.ts was not found")
	}
	list := regexp.MustCompile(`(?s)HETZNER_SUPPORTED_DATA_KINDS = \[(.*?)\]`).FindSubmatch(src)
	if list == nil {
		t.Fatal("HETZNER_SUPPORTED_DATA_KINDS not found in hetzner-services.ts")
	}
	mapped := regexp.MustCompile(`"([a-z_]+)"`).FindAllSubmatch(list[1], -1)
	if len(mapped) == 0 {
		t.Fatal("HETZNER_SUPPORTED_DATA_KINDS lists no kind — the matcher went blind")
	}
	refusal := regexp.MustCompile(`(?i)\x60?([a-z_]+)\x60?[^.]{0,40}\b(?:still )?refuse`)
	for _, r := range refusal.FindAllSubmatch(header, -1) {
		for _, k := range mapped {
			if string(r[1]) == string(k[1]) {
				t.Errorf("the hetzner-services.ts header says Hetzner refuses %s, which the file maps onto a chart", k[1])
			}
		}
	}
}
