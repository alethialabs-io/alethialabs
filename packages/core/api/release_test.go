// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
)

// bundleServer answers GET /api/cli/projects/shop/release?env=prod with body, naming digest as its
// sha256.
func bundleServer(t *testing.T, body, digest string) *Client {
	t.Helper()
	return newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/projects/shop/release" || r.URL.Query().Get("env") != "prod" {
			t.Errorf("%s %s?%s, want GET /api/cli/projects/shop/release?env=prod", r.Method, r.URL.Path, r.URL.RawQuery)
		}
		w.Header().Set("X-Alethia-Bundle-Sha256", digest)
		w.Header().Set("X-Alethia-Bundle-Resources", "47")
		w.Header().Set("X-Alethia-Release-Ref", "shop/prod")
		w.Header().Set("Content-Disposition", `attachment; filename="../../etc/shop-prod-handover.tar.gz"`)
		_, _ = w.Write([]byte(body))
	}))
}

// sha256Hex is the lowercase hex sha256 of s.
func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestDownloadHandoverBundle_ReadsTheBytesAndWhatTheHeadersSay(t *testing.T) {
	isolateConfigDir(t)
	c := bundleServer(t, "tarball", sha256Hex("tarball"))

	b, err := c.DownloadHandoverBundle("shop", "prod")
	if err != nil {
		t.Fatal(err)
	}
	if string(b.Bytes) != "tarball" || b.SHA256 != sha256Hex("tarball") || b.Resources != 47 || b.Ref != "shop/prod" {
		t.Errorf("decoded %+v", b)
	}
	// The suggested name is reduced to its base name: a header can never point the write elsewhere.
	if b.FileName != "shop-prod-handover.tar.gz" {
		t.Errorf("file name = %q, want the base name only", b.FileName)
	}
}

func TestDownloadHandoverBundle_RefusesBytesThatDoNotMatchTheirDigest(t *testing.T) {
	isolateConfigDir(t)
	c := bundleServer(t, "tarball", sha256Hex("something else"))

	if _, err := c.DownloadHandoverBundle("shop", "prod"); err == nil || !strings.Contains(err.Error(), "nothing was written") {
		t.Fatalf("err = %v, want a digest mismatch refusal", err)
	}
}

func TestDownloadHandoverBundle_KeepsTheControlPlanesRefusal(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "needs project:release", "code": "forbidden"})
	}))

	_, err := c.DownloadHandoverBundle("shop", "prod")
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusForbidden || apiErr.Code != "forbidden" {
		t.Fatalf("err = %v, want the 403 forbidden kept", err)
	}
}

func TestReleaseEnvironment_PostsTheBodyAndDecodesBothAnswers(t *testing.T) {
	isolateConfigDir(t)
	answers := []map[string]any{
		{"status": "approval_required", "bundle_sha256": strings.Repeat("a", 64), "approve_path": "/approvals/a1",
			"approval": approvalBody(ApprovalStatusPending)["approval"]},
		{"status": "released", "resources": 47, "bundle_sha256": strings.Repeat("a", 64), "approval_id": "a1"},
	}
	var bodies []ReleaseRequest
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodPost || r.URL.Path != "/api/cli/projects/shop/release" {
			t.Errorf("%s %s, want POST /api/cli/projects/shop/release", r.Method, r.URL.Path)
		}
		var body ReleaseRequest
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		_ = json.NewEncoder(w).Encode(answers[len(bodies)-1])
	}))
	req := ReleaseRequest{Env: "prod", Confirm: "shop/prod", Reason: "moving out", BundleSHA256: strings.Repeat("a", 64)}

	first, err := c.ReleaseEnvironment("shop", req)
	if err != nil {
		t.Fatal(err)
	}
	if first.Status != ReleaseStatusApprovalRequired || first.Approval == nil || first.Approval.ID != "a1" || first.ApprovePath != "/approvals/a1" {
		t.Errorf("first = %+v", first)
	}
	second, err := c.ReleaseEnvironment("shop", req)
	if err != nil {
		t.Fatal(err)
	}
	if second.Status != ReleaseStatusReleased || second.Resources == nil || *second.Resources != 47 ||
		second.ApprovalID == nil || *second.ApprovalID != "a1" {
		t.Errorf("second = %+v", second)
	}
	if len(bodies) != 2 || bodies[0] != req {
		t.Errorf("bodies = %+v, want %+v twice", bodies, req)
	}
}

func TestAttachmentName_NeverNamesAPathOrNothingUseful(t *testing.T) {
	for header, want := range map[string]string{
		`attachment; filename="shop-prod-handover.tar.gz"`: "shop-prod-handover.tar.gz",
		`attachment; filename="..\\..\\x.tar.gz"`:          "x.tar.gz",
		`attachment; filename=".."`:                        "",
		"":                                                 "",
		"attachment; filename":                             "",
	} {
		if got := attachmentName(header); got != want {
			t.Errorf("attachmentName(%q) = %q, want %q", header, got, want)
		}
	}
}

func TestReleaseEnvironment_KeepsTheControlPlanesRefusal(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "download it again", "code": "stale_bundle"})
	}))

	_, err := c.ReleaseEnvironment("shop", ReleaseRequest{Env: "prod"})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "stale_bundle" {
		t.Fatalf("err = %v, want the 409 stale_bundle kept", err)
	}
}

func TestDownloadHandoverBundle_AnUnreachableControlPlaneIsAnError(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	c.baseURL = "http://127.0.0.1:1/api"

	if _, err := c.DownloadHandoverBundle("shop", "prod"); err == nil {
		t.Fatal("a control plane nobody answers on must fail the download")
	}
}
