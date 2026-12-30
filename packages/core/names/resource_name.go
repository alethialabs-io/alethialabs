// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package names

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// ProjectResourceName is the name a project's cloud objects are derived from (the tfvars
// `project_name`, the OpenTofu workspace): its frozen resource name when it has one, which is its
// slug and so already [a-z0-9-] within 63 characters; otherwise, for a project created before
// resource names existed, its display name exactly as it was always sent, so no live resource is
// renamed.
func ProjectResourceName(projectName, resourceName string) string {
	if resourceName != "" {
		return resourceName
	}
	return projectName
}

// BoundedUnique caps a name assembled from a unique part (`byo-<resource name>`) at SlugMaxLength
// WITHOUT letting two different inputs meet: a name over the limit keeps its first 54 characters
// and ends in `-` and 8 hex digits of its SHA-256, so the cut cannot make two names one. A name
// within the limit is returned as it is.
func BoundedUnique(name string) string {
	if len(name) <= SlugMaxLength {
		return name
	}
	sum := sha256.Sum256([]byte(name))
	return strings.TrimRight(name[:SlugMaxLength-9], "-") + "-" + hex.EncodeToString(sum[:])[:8]
}
