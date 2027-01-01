// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"errors"
	"io"
	"regexp"
	"testing"
)

// TestAlbIngressGroup checks the shared-ALB group name: stable per environment id, distinct between
// environments, a valid IngressGroup name, and absent for a snapshot with no environment id.
func TestAlbIngressGroup(t *testing.T) {
	a := albIngressGroup("8f14e45f-ceea-467a-9575-1c0c3e2f1a01")
	if a != albIngressGroup("8f14e45f-ceea-467a-9575-1c0c3e2f1a01") {
		t.Error("the group must be stable for one environment")
	}
	if a == albIngressGroup("c9f0f895-fb98-4b91-9a3c-4f1d2e3c4b5a") {
		t.Error("two environments must not share a group")
	}
	if !regexp.MustCompile(`^alethia-[0-9a-f]{12}$`).MatchString(a) {
		t.Errorf("group %q is not alethia-<12 hex>", a)
	}
	if g := albIngressGroup(""); g != "" {
		t.Errorf("no environment id must mean no group, got %q", g)
	}
}

// TestLiveLegacyIngresses: the cluster's old-shape Ingresses are read on the clouds that changed; a
// failed read says "unread" so nothing moves; other clouds read nothing.
func TestLiveLegacyIngresses(t *testing.T) {
	orig := readAppIngresses
	t.Cleanup(func() { readAppIngresses = orig })

	readAppIngresses = func() (string, error) {
		return `{"items":[{"metadata":{"name":"web","labels":{"app.kubernetes.io/name":"web"}},"spec":{}}]}`, nil
	}
	names, unread := liveLegacyIngresses("hetzner", io.Discard)
	if unread || !names["web"] {
		t.Fatalf("hetzner: got %v unread=%v", names, unread)
	}

	readAppIngresses = func() (string, error) { return "", errors.New("connection refused") }
	names, unread = liveLegacyIngresses("azure", io.Discard)
	if !unread || names != nil {
		t.Fatalf("a failed read must be unread: got %v unread=%v", names, unread)
	}

	called := false
	readAppIngresses = func() (string, error) { called = true; return "", nil }
	if names, unread = liveLegacyIngresses("gcp", io.Discard); names != nil || unread || called {
		t.Fatalf("gcp must read nothing: got %v unread=%v called=%v", names, unread, called)
	}
}
