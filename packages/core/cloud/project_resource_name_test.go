// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/names"
)

// TestResourceNamesFitTheTemplates pins that a resource name is always what the templates can name
// objects from: [a-z0-9-], no leading or trailing dash, at most names.SlugMaxLength.
func TestResourceNamesFitTheTemplates(t *testing.T) {
	for _, name := range []string{"Плащания", "Тест", "Web Shop", "Ελληνικά", "Straße", "a very long project name that goes well past the sixty three character limit of a label"} {
		slug := names.ProjectSlugOrEmpty(name, names.SlugMaxLength)
		if slug == "" {
			t.Fatalf("ProjectSlugOrEmpty(%q) is empty", name)
		}
		if len(slug) > names.SlugMaxLength || !names.NamespacePattern.MatchString(slug) {
			t.Errorf("resource name %q for %q is not a DNS label within %d", slug, name, names.SlugMaxLength)
		}
	}
}
