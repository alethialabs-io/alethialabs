// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
)

func resetTofuSeams(t *testing.T) {
	t.Helper()
	origLookPath := lookPath
	origHTTPGet := httpGet
	origStartedHook := startedHook
	origProbeVersion := probeVersion
	origLoadCatalog := loadCatalog
	origLookCosign := lookCosign
	origVerifySums := verifySums
	t.Cleanup(func() {
		lookCosign = origLookCosign
		verifySums = origVerifySums
		loadCatalog = origLoadCatalog
		probeVersion = origProbeVersion
		lookPath = origLookPath
		httpGet = origHTTPGet
		startedHook = origStartedHook
	})
}

func TestCancelGracePeriod(t *testing.T) {
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "")
	if got := cancelGracePeriod(); got != DefaultCancelGracePeriod {
		t.Fatalf("default cancelGracePeriod = %s, want %s", got, DefaultCancelGracePeriod)
	}
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "0")
	if got := cancelGracePeriod(); got != 0 {
		t.Fatalf("zero cancelGracePeriod = %s, want 0", got)
	}
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "17")
	if got := cancelGracePeriod(); got != 17*time.Second {
		t.Fatalf("configured cancelGracePeriod = %s, want 17s", got)
	}
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "-1")
	if got := cancelGracePeriod(); got != DefaultCancelGracePeriod {
		t.Fatalf("negative cancelGracePeriod = %s, want default", got)
	}
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "bad")
	if got := cancelGracePeriod(); got != DefaultCancelGracePeriod {
		t.Fatalf("invalid cancelGracePeriod = %s, want default", got)
	}
}

func TestOverrideTfvarsFromMapWritesJSONAndReportsMarshalErrors(t *testing.T) {
	dir := t.TempDir()
	path, err := OverrideTfvarsFromMap(dir, map[string]interface{}{
		"name": "alethia",
		"tags": []string{"managed", "test"},
	})
	if err != nil {
		t.Fatalf("OverrideTfvarsFromMap: %v", err)
	}
	if path != filepath.Join(dir, "tofu.tfvars.json") {
		t.Fatalf("path = %q", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read tfvars: %v", err)
	}
	if !strings.HasSuffix(string(data), "\n") || !strings.Contains(string(data), `"name": "alethia"`) {
		t.Fatalf("tfvars JSON not formatted as expected:\n%s", data)
	}

	_, err = OverrideTfvarsFromMap(dir, map[string]interface{}{"bad": func() {}})
	if err == nil || !strings.Contains(err.Error(), "failed to encode tfvars") {
		t.Fatalf("marshal error = %v, want encode failure", err)
	}
}

// testVerify is the catalog's real verify block, so the identity a test sees is the one a run uses.
var testVerify = compat.EngineVerify{
	Method:                    "cosign-keyless",
	CertificateIdentityPrefix: "https://github.com/opentofu/opentofu/.github/workflows/release.yml@refs/heads/",
	PrereleaseRef:             "main",
	CertificateOIDCIssuer:     "https://token.actions.githubusercontent.com",
}

// testBase is a release base no test may reach over the network: the httpGet seam serves it.
const testBase = "https://releases.invalid/opentofu"

// fakeSig is the stand-in signature over a SUMS body: only the exact bytes it was made from verify.
func fakeSig(sums []byte) []byte {
	return []byte(fmt.Sprintf("signed:%x", sha256.Sum256(sums)))
}

// fakeRelease is one OpenTofu release as a release page serves it: the zip for this OS/arch, the
// SHA256SUMS file listing it, and the SUMS file's signature and certificate.
type fakeRelease struct {
	ver       string
	files     map[string][]byte
	requested []string
	verified  []string // "<identity>|<issuer>" per verification
}

// newFakeRelease builds a signed release of ver carrying zipBytes.
func newFakeRelease(ver string, zipBytes []byte) *fakeRelease {
	asset := fmt.Sprintf("tofu_%s_%s_%s.zip", ver, runtime.GOOS, runtime.GOARCH)
	sumsName := fmt.Sprintf("tofu_%s_SHA256SUMS", ver)
	sums := []byte(fmt.Sprintf("%x  tofu_%s_other_arch.zip\n%x  %s\n", sha256.Sum256([]byte("other")), ver, sha256.Sum256(zipBytes), asset))
	return &fakeRelease{ver: ver, files: map[string][]byte{
		asset:             zipBytes,
		sumsName:          sums,
		sumsName + ".sig": fakeSig(sums),
		sumsName + ".pem": []byte("-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n"),
	}}
}

// sumsName is the release's SHA256SUMS file name.
func (r *fakeRelease) sumsName() string { return fmt.Sprintf("tofu_%s_SHA256SUMS", r.ver) }

// asset is the release's zip name for this OS/arch.
func (r *fakeRelease) asset() string {
	return fmt.Sprintf("tofu_%s_%s_%s.zip", r.ver, runtime.GOOS, runtime.GOARCH)
}

// tamperSums flips one byte of the first checksum while keeping the original signature, the way
// scripts/verify-opentofu-release.sh --self-test does.
func (r *fakeRelease) tamperSums() {
	sums := append([]byte(nil), r.files[r.sumsName()]...)
	if sums[0] == '0' {
		sums[0] = '1'
	} else {
		sums[0] = '0'
	}
	r.files[r.sumsName()] = sums
}

// get serves one URL of the release under base, or a 404-style error.
func (r *fakeRelease) get(base, url string) ([]byte, error) {
	r.requested = append(r.requested, url)
	prefix := base + "/v" + r.ver + "/"
	if !strings.HasPrefix(url, prefix) {
		return nil, fmt.Errorf("GET %s: not under %s", url, prefix)
	}
	body, ok := r.files[strings.TrimPrefix(url, prefix)]
	if !ok {
		return nil, fmt.Errorf("GET %s: status 404", url)
	}
	return body, nil
}

// install points the httpGet, lookCosign and verifySums seams at this release, with a stand-in
// cosign that accepts exactly the bytes the signature was made over and needs a certificate.
func (r *fakeRelease) install(t *testing.T) {
	t.Helper()
	httpGet = func(_ context.Context, url string) ([]byte, error) { return r.get(testBase, url) }
	lookCosign = func() (string, error) { return "/fake/cosign", nil }
	verifySums = func(_ context.Context, cosign string, s sumsSignature, identity, issuer string) error {
		if cosign != "/fake/cosign" {
			t.Errorf("verifySums cosign = %q, want the looked-up one", cosign)
		}
		r.verified = append(r.verified, identity+"|"+issuer)
		if len(s.Cert) == 0 {
			return errors.New("Error: no certificate")
		}
		if !bytes.Equal(s.Sig, fakeSig(s.Sums)) {
			return errors.New("Error: verifying blob [SHA256SUMS]: invalid signature when validating ASN.1 encoded signature\nmain.go:74: error during command execution")
		}
		return nil
	}
}

// fetchedZip reports whether the release zip was requested.
func (r *fakeRelease) fetchedZip() bool {
	for _, u := range r.requested {
		if strings.HasSuffix(u, ".zip") {
			return true
		}
	}
	return false
}

func TestSHA256For(t *testing.T) {
	got, err := sha256For("abc  other.zip\n0123  tofu.zip\n", "tofu.zip")
	if err != nil || got != "0123" {
		t.Fatalf("sha256For = %q, %v; want 0123", got, err)
	}
	if got, err := sha256For("4567 *tofu.zip\n", "tofu.zip"); err != nil || got != "4567" {
		t.Fatalf("sha256For binary-mode line = %q, %v; want 4567", got, err)
	}
	if _, err := sha256For("abc  other.zip\n", "missing.zip"); err == nil {
		t.Fatal("sha256For returned nil error for missing asset")
	}
}

// TestDownloadTofu_VerifiesTheSignatureThenTheChecksum is §5.2's happy path: the SUMS file is
// verified against the identity for the version's minor before the zip is even fetched, and the
// binary lands at dst executable.
func TestDownloadTofu_VerifiesTheSignatureThenTheChecksum(t *testing.T) {
	resetTofuSeams(t)
	rel := newFakeRelease("1.12.13", tofuZip(t, "bin/tofu", "fake-tofu"))
	rel.install(t)

	dst := filepath.Join(t.TempDir(), "tofu")
	if err := downloadTofu(context.Background(), "1.12.13", testBase, dst, testVerify); err != nil {
		t.Fatalf("downloadTofu: %v", err)
	}
	if data, err := os.ReadFile(dst); err != nil || string(data) != "fake-tofu" {
		t.Fatalf("extracted tofu = %q, %v; want fake-tofu", data, err)
	}
	if info, err := os.Stat(dst); err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("mode = %v err=%v, want 0755", info.Mode().Perm(), err)
	}
	wantID := "https://github.com/opentofu/opentofu/.github/workflows/release.yml@refs/heads/v1.12|https://token.actions.githubusercontent.com"
	if len(rel.verified) != 1 || rel.verified[0] != wantID {
		t.Fatalf("verified %v, want one verification as %s", rel.verified, wantID)
	}
	want := []string{
		testBase + "/v1.12.13/tofu_1.12.13_SHA256SUMS",
		testBase + "/v1.12.13/tofu_1.12.13_SHA256SUMS.sig",
		testBase + "/v1.12.13/tofu_1.12.13_SHA256SUMS.pem",
		testBase + "/v1.12.13/" + rel.asset(),
	}
	if strings.Join(rel.requested, "\n") != strings.Join(want, "\n") {
		t.Fatalf("requested\n%s\nwant\n%s", strings.Join(rel.requested, "\n"), strings.Join(want, "\n"))
	}
}

// TestDownloadTofu_RefusesWhatDoesNotVerify is the unit's "done when": a tampered SUMS file, a
// missing signature or certificate, and a runner without cosign are all refused, nothing is written,
// and the zip is never trusted. There is no SHA256-only fallback.
func TestDownloadTofu_RefusesWhatDoesNotVerify(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(r *fakeRelease)
		want   string
	}{
		{
			name:   "tampered SUMS file",
			mutate: func(r *fakeRelease) { r.tamperSums() },
			want:   "OpenTofu 1.12.13 failed signature verification and was not used: Error: verifying blob [SHA256SUMS]: invalid signature when validating ASN.1 encoded signature",
		},
		{
			name:   "signature missing",
			mutate: func(r *fakeRelease) { delete(r.files, r.sumsName()+".sig") },
			want:   "failed to download tofu_1.12.13_SHA256SUMS.sig",
		},
		{
			name:   "certificate missing",
			mutate: func(r *fakeRelease) { delete(r.files, r.sumsName()+".pem") },
			want:   "failed to download tofu_1.12.13_SHA256SUMS.pem",
		},
		{
			name:   "SUMS file missing",
			mutate: func(r *fakeRelease) { delete(r.files, r.sumsName()) },
			want:   "failed to download tofu_1.12.13_SHA256SUMS",
		},
		{
			name:   "empty certificate",
			mutate: func(r *fakeRelease) { r.files[r.sumsName()+".pem"] = nil },
			want:   "failed signature verification and was not used: Error: no certificate",
		},
		{
			name:   "signature over another SUMS file",
			mutate: func(r *fakeRelease) { r.files[r.sumsName()+".sig"] = fakeSig([]byte("another release")) },
			want:   "failed signature verification and was not used",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resetTofuSeams(t)
			rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", "real"))
			tt.mutate(rel)
			rel.install(t)

			dir := t.TempDir()
			err := downloadTofu(context.Background(), "1.12.13", testBase, filepath.Join(dir, "tofu"), testVerify)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("downloadTofu error = %v, want containing %q", err, tt.want)
			}
			if rel.fetchedZip() {
				t.Fatal("the zip was fetched although its SUMS file never verified")
			}
			if entries, _ := os.ReadDir(dir); len(entries) != 0 {
				t.Fatalf("dir holds %d entries after a refused download, want 0", len(entries))
			}
		})
	}

	t.Run("no cosign on the runner", func(t *testing.T) {
		resetTofuSeams(t)
		rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", "real"))
		rel.install(t)
		lookCosign = func() (string, error) { return "", errors.New("not found") }
		err := downloadTofu(context.Background(), "1.12.13", testBase, filepath.Join(t.TempDir(), "tofu"), testVerify)
		want := "OpenTofu 1.12.13 must be downloaded, and verifying the download needs cosign, which this runner does not have. Install cosign, or use a runner image that bakes 1.12.13"
		if err == nil || err.Error() != want {
			t.Fatalf("downloadTofu error = %v, want %q", err, want)
		}
		if len(rel.requested) != 0 {
			t.Fatalf("requested %v before knowing it could verify them", rel.requested)
		}
	})

	t.Run("a verify method other than cosign-keyless", func(t *testing.T) {
		resetTofuSeams(t)
		newFakeRelease("1.12.13", tofuZip(t, "tofu", "real")).install(t)
		v := testVerify
		v.Method = "sha256"
		err := downloadTofu(context.Background(), "1.12.13", testBase, filepath.Join(t.TempDir(), "tofu"), v)
		if err == nil || !strings.Contains(err.Error(), "cannot be verified") {
			t.Fatalf("downloadTofu error = %v, want the method refusal", err)
		}
	})
}

// TestDownloadTofu_FailuresAfterVerification covers a verified SUMS file whose zip is unavailable,
// does not match, or carries no `tofu`.
func TestDownloadTofu_FailuresAfterVerification(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(r *fakeRelease)
		want   string
	}{
		{name: "zip unavailable", mutate: func(r *fakeRelease) { delete(r.files, r.asset()) }, want: "failed to download " + fmt.Sprintf("tofu_1.2.3_%s_%s.zip", runtime.GOOS, runtime.GOARCH)},
		{name: "zip does not match the signed SUMS", mutate: func(r *fakeRelease) { r.files[r.asset()] = tofuZip(t, "tofu", "swapped") }, want: "checksum mismatch"},
		{name: "asset not listed", mutate: func(r *fakeRelease) {
			sums := []byte("abc  tofu_1.2.3_plan9_mips.zip\n")
			r.files[r.sumsName()] = sums
			r.files[r.sumsName()+".sig"] = fakeSig(sums)
		}, want: "no checksum for"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resetTofuSeams(t)
			rel := newFakeRelease("1.2.3", tofuZip(t, "tofu", "real"))
			tt.mutate(rel)
			rel.install(t)
			err := downloadTofu(context.Background(), "1.2.3", testBase, filepath.Join(t.TempDir(), "tofu"), testVerify)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("downloadTofu error = %v, want containing %q", err, tt.want)
			}
		})
	}

	t.Run("zip lacks the tofu binary", func(t *testing.T) {
		resetTofuSeams(t)
		newFakeRelease("1.2.3", tofuZip(t, "README.md", "x")).install(t)
		err := downloadTofu(context.Background(), "1.2.3", testBase, filepath.Join(t.TempDir(), "tofu"), testVerify)
		if err == nil || !strings.Contains(err.Error(), "`tofu` binary not found") {
			t.Fatalf("downloadTofu error = %v, want the missing-binary failure", err)
		}
	})
}

// TestSigningIdentity pins the identity rule scripts/verify-opentofu-release.sh uses.
func TestSigningIdentity(t *testing.T) {
	for v, want := range map[string]string{
		"1.13.11":       testVerify.CertificateIdentityPrefix + "v1.13",
		"1.6.0":         testVerify.CertificateIdentityPrefix + "v1.6",
		"1.14.0-alpha1": testVerify.CertificateIdentityPrefix + "main",
		"1.14.0-beta2":  testVerify.CertificateIdentityPrefix + "main",
	} {
		if got, err := signingIdentity(v, testVerify); err != nil || got != want {
			t.Errorf("signingIdentity(%q) = %q, %v; want %q", v, got, err, want)
		}
	}
	if _, err := signingIdentity("latest", testVerify); err == nil {
		t.Error("signingIdentity accepted a version with no MAJOR.MINOR")
	}
}

// TestCosignVerifyBlob_RunsCosignAsTheScriptDoes runs the real verifier against a stand-in cosign:
// the argv must name the identity, the issuer, the .sig, the .pem and the SUMS file, and a failure
// surfaces cosign's error line.
func TestCosignVerifyBlob_RunsCosignAsTheScriptDoes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in cosign is a shell script")
	}
	dir := t.TempDir()
	argv := filepath.Join(dir, "argv")
	cosign := filepath.Join(dir, "cosign")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > '" + argv + "'\n" +
		"last=''; for a in \"$@\"; do last=\"$a\"; done\n" +
		"if [ \"$(cat \"$last\")\" = 'good sums' ] && [ \"$(cat \"$last.sig\")\" = 'good sig' ]; then echo 'Verified OK'; exit 0; fi\n" +
		"echo 'tlog lookup...'; echo 'Error: verifying blob: invalid signature' >&2; exit 1\n"
	if err := os.WriteFile(cosign, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	s := sumsSignature{Sums: []byte("good sums"), Sig: []byte("good sig"), Cert: []byte("cert")}
	if err := cosignVerifyBlob(context.Background(), cosign, s, "ID", "ISSUER"); err != nil {
		t.Fatalf("cosignVerifyBlob: %v", err)
	}
	got, err := os.ReadFile(argv)
	if err != nil {
		t.Fatal(err)
	}
	args := strings.Split(strings.TrimSpace(string(got)), "\n")
	if len(args) != 10 || args[0] != "verify-blob" || args[1] != "--certificate-identity" || args[2] != "ID" ||
		args[3] != "--certificate-oidc-issuer" || args[4] != "ISSUER" || args[5] != "--signature" || args[6] != args[9]+".sig" ||
		args[7] != "--certificate" || args[8] != args[9]+".pem" {
		t.Fatalf("cosign argv = %q", args)
	}

	s.Sums = []byte("tampered sums")
	err = cosignVerifyBlob(context.Background(), cosign, s, "ID", "ISSUER")
	if err == nil || err.Error() != "Error: verifying blob: invalid signature" {
		t.Fatalf("cosignVerifyBlob on a tampered file = %v, want cosign's error line", err)
	}
}

// serveRelease serves rel from a local HTTP server, as a release page or mirror would, and returns
// the base URL; nothing leaves the machine.
func serveRelease(t *testing.T, rel *fakeRelease) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, ok := rel.files[strings.TrimPrefix(req.URL.Path, "/opentofu/v"+rel.ver+"/")]
		if !ok || !strings.HasPrefix(req.URL.Path, "/opentofu/v"+rel.ver+"/") {
			http.NotFound(w, req)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	return srv.URL + "/opentofu"
}

// stubDownloadRunner leaves the runner with no baked engine, no PATH engine and an empty cache, and
// a catalog whose release base is base.
func stubDownloadRunner(t *testing.T, base string) string {
	t.Helper()
	resetTofuSeams(t)
	t.Setenv(EngineDirEnv, t.TempDir())
	cache := t.TempDir()
	t.Setenv(EngineCacheDirEnv, cache)
	t.Setenv(engineSourceEnv, "")
	lookPath = func(string) (string, error) { return "", errors.New("no tofu on PATH") }
	probeVersion = defaultProbeVersion
	loadCatalog = func() (compat.EngineCatalog, error) {
		return compat.EngineCatalog{ID: "opentofu", Default: "1.13.11", Verify: testVerify, ReleaseBaseURL: base}, nil
	}
	return cache
}

// TestEnsureBinary_DownloadsVerifiesAndCaches is §5.1 step 5 end to end over a local server: a
// version nothing on the runner carries is downloaded, verified and cached, and the next run uses
// the cache without downloading again.
func TestEnsureBinary_DownloadsVerifiesAndCaches(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in engine is a shell script")
	}
	engine := "#!/bin/sh\necho '{\"terraform_version\":\"1.12.13\"}'\n"
	rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", engine))
	base := serveRelease(t, rel)
	cache := stubDownloadRunner(t, base)
	rel.install(t)
	httpGet = defaultHTTPGet // the stand-in cosign stays; the fetch is real, against the local server

	eng, err := ensureBinary(context.Background(), "1.12.13")
	if err != nil {
		t.Fatalf("ensureBinary: %v", err)
	}
	want := filepath.Join(cache, "1.12.13", "tofu")
	if eng.Source != EngineSourceDownload || eng.Path != want || eng.Ran != "1.12.13" || !eng.Matches() {
		t.Fatalf("engine = %+v, want the downloaded engine at %s", eng, want)
	}

	httpGet = func(context.Context, string) ([]byte, error) {
		t.Fatal("a cached engine was downloaded again")
		return nil, nil
	}
	eng, err = ensureBinary(context.Background(), "1.12.13")
	if err != nil || eng.Source != EngineSourceCache || eng.Path != want {
		t.Fatalf("second ensureBinary = %+v, %v; want the cached engine", eng, err)
	}
}

// TestEnsureBinary_RefusesATamperedDownload proves a tampered SUMS file served by the release base
// leaves the cache empty and the run refused.
func TestEnsureBinary_RefusesATamperedDownload(t *testing.T) {
	rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", "#!/bin/sh\nexit 0\n"))
	rel.tamperSums()
	cache := stubDownloadRunner(t, serveRelease(t, rel))
	rel.install(t)
	httpGet = defaultHTTPGet

	_, err := ensureBinary(context.Background(), "1.12.13")
	if err == nil || !strings.Contains(err.Error(), "OpenTofu 1.12.13 failed signature verification and was not used") {
		t.Fatalf("ensureBinary err = %v, want the signature refusal", err)
	}
	if entries, _ := os.ReadDir(filepath.Join(cache, "1.12.13")); len(entries) != 0 {
		t.Fatalf("cache holds %d entries after a refused download, want 0", len(entries))
	}
}

// TestEnsureBinary_DownloadsFromAMirror is §6.1's mirror source end to end over a local server: the
// engine comes from the mirror, not the catalog's release base, and its SUMS file is still verified
// against the catalog's upstream identity, so the mirror is a transport and not a trust root.
func TestEnsureBinary_DownloadsFromAMirror(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in engine is a shell script")
	}
	rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", "#!/bin/sh\necho '{\"terraform_version\":\"1.12.13\"}'\n"))
	mirror := serveRelease(t, rel)
	cache := stubDownloadRunner(t, testBase) // the release base is unreachable: only the mirror serves
	rel.install(t)
	httpGet = defaultHTTPGet
	t.Setenv(engineSourceEnv, "mirror:"+mirror+"/")

	eng, err := ensureBinary(context.Background(), "1.12.13")
	if err != nil {
		t.Fatalf("ensureBinary: %v", err)
	}
	if want := filepath.Join(cache, "1.12.13", "tofu"); eng.Source != EngineSourceDownload || eng.Path != want {
		t.Fatalf("engine = %+v, want the engine downloaded from the mirror into %s", eng, want)
	}
	wantID := testVerify.CertificateIdentityPrefix + "v1.12|" + testVerify.CertificateOIDCIssuer
	if len(rel.verified) != 1 || rel.verified[0] != wantID {
		t.Fatalf("verified = %q, want one verification against the upstream identity %q", rel.verified, wantID)
	}
}

// TestEnsureBinary_AMirrorCannotServeATamperedRelease: a mirror serving a SUMS file the signature does
// not cover is refused exactly as upstream would be.
func TestEnsureBinary_AMirrorCannotServeATamperedRelease(t *testing.T) {
	rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", "#!/bin/sh\nexit 0\n"))
	rel.tamperSums()
	mirror := serveRelease(t, rel)
	cache := stubDownloadRunner(t, testBase)
	rel.install(t)
	httpGet = defaultHTTPGet
	t.Setenv(engineSourceEnv, "mirror:"+mirror)

	_, err := ensureBinary(context.Background(), "1.12.13")
	if err == nil || !strings.Contains(err.Error(), "OpenTofu 1.12.13 failed signature verification and was not used") {
		t.Fatalf("ensureBinary err = %v, want the signature refusal", err)
	}
	if rel.fetchedZip() {
		t.Fatal("the zip was fetched although the SUMS signature did not verify")
	}
	if entries, _ := os.ReadDir(filepath.Join(cache, "1.12.13")); len(entries) != 0 {
		t.Fatalf("cache holds %d entries after a refused download, want 0", len(entries))
	}
}

// TestEnsureBinary_BakedOnlyIgnoresTheCache: with baked-only the only engines are the image's, so a
// usable engine in the cache is not used either (§6.1).
func TestEnsureBinary_BakedOnlyIgnoresTheCache(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in engine is a shell script")
	}
	cache := stubDownloadRunner(t, testBase)
	dir := filepath.Join(cache, "1.12.13")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tofu"), []byte("#!/bin/sh\necho '{\"terraform_version\":\"1.12.13\"}'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	httpGet = func(context.Context, string) ([]byte, error) {
		t.Fatal("ensureBinary downloaded although the source is baked-only")
		return nil, nil
	}

	// Control: with the default source the cached engine is used.
	if eng, err := ensureBinary(context.Background(), "1.12.13"); err != nil || eng.Source != EngineSourceCache {
		t.Fatalf("upstream ensureBinary = %+v, %v; want the cached engine", eng, err)
	}
	t.Setenv(engineSourceEnv, "baked-only")
	if eng, err := ensureBinary(context.Background(), "1.12.13"); err == nil || !strings.Contains(err.Error(), "ALETHIA_ENGINE_SOURCE=baked-only does not allow downloading it") {
		t.Fatalf("baked-only ensureBinary = %+v, %v; want the refusal", eng, err)
	}
}

// TestEnsureBinary_DownloadOnlyWhenTheSourceAllows covers step 6: a baked-only or unparsable engine
// source, or a catalog that cannot be read, means no download and the named refusal.
func TestEnsureBinary_DownloadOnlyWhenTheSourceAllows(t *testing.T) {
	forbid := func(t *testing.T) {
		httpGet = func(context.Context, string) ([]byte, error) {
			t.Fatal("ensureBinary downloaded although it may not")
			return nil, nil
		}
	}
	for _, src := range []string{"baked-only", "mirror:http://mirror.example/tofu", "offline"} {
		t.Run(src, func(t *testing.T) {
			stubDownloadRunner(t, testBase)
			forbid(t)
			t.Setenv(engineSourceEnv, src)
			_, err := ensureBinary(context.Background(), "1.12.13")
			want := "it is not baked into the image (" + os.Getenv(EngineDirEnv) + "), not in the engine cache, and ALETHIA_ENGINE_SOURCE=" + src + " does not allow downloading it."
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Fatalf("ensureBinary err = %v, want containing %q", err, want)
			}
		})
	}
	t.Run("catalog unreadable", func(t *testing.T) {
		stubDownloadRunner(t, testBase)
		forbid(t)
		loadCatalog = func() (compat.EngineCatalog, error) { return compat.EngineCatalog{}, errors.New("broken") }
		if _, err := ensureBinary(context.Background(), "1.12.13"); err == nil || !strings.Contains(err.Error(), "does not allow downloading it") {
			t.Fatalf("ensureBinary err = %v, want the refusal", err)
		}
	})
	t.Run("a denied release is refused before any download", func(t *testing.T) {
		stubDownloadRunner(t, testBase)
		forbid(t)
		loadCatalog = func() (compat.EngineCatalog, error) {
			return compat.EngineCatalog{Default: "1.13.11", Verify: testVerify, ReleaseBaseURL: testBase,
				Deny: []compat.EngineRule{{Versions: "= 1.12.13", Reason: "It corrupts state on apply."}}}, nil
		}
		if _, err := ensureBinary(context.Background(), "1.12.13"); err == nil || !strings.Contains(err.Error(), "is refused: It corrupts state on apply.") {
			t.Fatalf("ensureBinary err = %v, want the denial", err)
		}
	})
}

// TestDefaultLookCosign falls back to a cosign on PATH when the image's is absent.
func TestDefaultLookCosign(t *testing.T) {
	if isExecutableFile(BakedCosignPath) {
		t.Skip("this host carries the image's cosign")
	}
	t.Setenv("PATH", t.TempDir())
	if _, err := defaultLookCosign(); err == nil {
		t.Fatal("defaultLookCosign found a cosign on an empty PATH")
	}
}

func tofuZip(t *testing.T, name, body string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create(name)
	if err != nil {
		t.Fatalf("create zip entry: %v", err)
	}
	if _, err := w.Write([]byte(body)); err != nil {
		t.Fatalf("write zip entry: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}
