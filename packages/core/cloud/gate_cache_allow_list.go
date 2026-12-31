// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The cache allow-list gate (service ledger D9).
//
// `caches.allowed_cidr_blocks` reaches a resource argument on AWS (`redis_allowed_cidr_blocks`) and on
// Alibaba Cloud (`kvstore_security_ips`). On the clouds below nothing reads it: the provider emits no
// variable for it, so the value was stored, shown back, and left out of the build without a word —
// the cache ended up reachable exactly as the template's defaults allow, not as the list said. This
// gate refuses the field there instead, with the reason the cloud cannot carry it.
//
// The reasons for Google Cloud and Azure are the ones infra/config-carriage-exclusions.yaml records
// for the same field; TestCacheAllowListRefusalsCoverTheRecordedExclusions holds the two together, so
// a cloud recorded there as unable to carry the field cannot be missing here.

// cacheAllowListRefusals maps each cloud whose template cannot carry a cache's allowed CIDR blocks to
// the reason a person reads.
var cacheAllowListRefusals = map[string]string{
	"gcp": "Memorystore has no per-cache IP allow-list: access is granted by the VPC the cache is " +
		"attached to, so manage reachability with the network's own rules instead",
	"azure": "Azure Managed Redis has no CIDR firewall, only a public-access on/off switch; reach it " +
		"from inside the cluster's network, which is always permitted",
	"hetzner": "on Hetzner Cloud the cache runs inside the cluster and is reachable only from it, so " +
		"there is no address range to allow",
}

// validateCacheAllowList refuses allowed CIDR blocks on a cache when the cloud cannot carry them. An
// empty list is the default everywhere and is never refused.
func validateCacheAllowList(config *types.ProjectConfig, cloud string) error {
	reason, refused := cacheAllowListRefusals[cloud]
	if !refused {
		return nil
	}
	for _, c := range config.Caches {
		if len(c.AllowedCidrBlocks) == 0 {
			continue
		}
		return configError(
			fmt.Sprintf("cache %q's allowed_cidr_blocks", c.Name),
			strings.Join(c.AllowedCidrBlocks, ", "),
			reason+"; clear the list and deploy again")
	}
	return nil
}
