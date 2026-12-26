// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"os"
	"strings"
	"testing"
)

// TestActivateOVH_ExportsAndRestores: the four variables are exported for the job and the previous
// values come back afterwards.
func TestActivateOVH_ExportsAndRestores(t *testing.T) {
	t.Setenv("OVH_ENDPOINT", "ovh-ca")
	t.Setenv("OVH_CLIENT_ID", "")
	t.Setenv("OVH_CLIENT_SECRET", "")
	t.Setenv("OVH_CLOUD_PROJECT_SERVICE", "")

	cleanup, err := ActivateOVH(OVHCredentials{ClientID: "cid", ClientSecret: "sec", ProjectID: "proj"}, false)
	if err != nil {
		t.Fatalf("ActivateOVH: %v", err)
	}
	want := map[string]string{"OVH_CLIENT_ID": "cid", "OVH_CLIENT_SECRET": "sec", "OVH_ENDPOINT": "ovh-eu", "OVH_CLOUD_PROJECT_SERVICE": "proj"}
	for k, v := range want {
		if got := os.Getenv(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	cleanup()
	if got := os.Getenv("OVH_ENDPOINT"); got != "ovh-ca" {
		t.Errorf("OVH_ENDPOINT not restored: %q", got)
	}
	if got := os.Getenv("OVH_CLIENT_SECRET"); got != "" {
		t.Errorf("OVH_CLIENT_SECRET left behind after cleanup")
	}
}

// TestActivateOVH_Refusals: a missing pair, a missing project and an unknown endpoint are refused,
// and no error echoes the secret.
func TestActivateOVH_Refusals(t *testing.T) {
	cases := []OVHCredentials{
		{ClientID: "cid", ProjectID: "p"},
		{ClientID: "cid", ClientSecret: "the-secret"},
		{ClientID: "cid", ClientSecret: "the-secret", ProjectID: "p", Endpoint: "ovh-mars"},
	}
	for _, c := range cases {
		if _, err := ActivateOVH(c, false); err == nil {
			t.Errorf("%+v was accepted", OVHCredentials{ClientID: c.ClientID, ProjectID: c.ProjectID, Endpoint: c.Endpoint})
		} else if strings.Contains(err.Error(), "the-secret") {
			t.Errorf("an error echoed the client secret: %v", err)
		}
	}
}

// TestActivateOVH_SelfManaged: the runner's own variables are required and left alone.
func TestActivateOVH_SelfManaged(t *testing.T) {
	t.Setenv("OVH_CLIENT_ID", "")
	t.Setenv("OVH_CLIENT_SECRET", "")
	if _, err := ActivateOVH(OVHCredentials{}, true); err == nil {
		t.Error("self-managed without OVH_CLIENT_ID/SECRET was accepted")
	}
	t.Setenv("OVH_CLIENT_ID", "own")
	t.Setenv("OVH_CLIENT_SECRET", "own-secret")
	cleanup, err := ActivateOVH(OVHCredentials{ClientID: "x", ClientSecret: "y"}, true)
	if err != nil {
		t.Fatalf("self-managed: %v", err)
	}
	cleanup()
	if os.Getenv("OVH_CLIENT_ID") != "own" {
		t.Error("self-managed mode overwrote the runner's own OVH_CLIENT_ID")
	}
}
