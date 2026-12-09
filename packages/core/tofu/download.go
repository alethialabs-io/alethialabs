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
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
)

// Verified engine download (docs/design/iac-engine-selection.md §5.2, §5.4). A version the runner
// neither bakes nor caches is fetched from the release base, and nothing in it is trusted until the
// SHA256SUMS file's keyless cosign signature verifies against the catalog's identity for that
// version's minor. Only then is the archive checked against its line in the verified SUMS file. The
// trust root is the same as the image build's (scripts/verify-opentofu-release.sh): the couplings
// drift test holds the script's constants equal to the catalog's `verify` block.
//
// There is no SHA256-only fallback: a checksum fetched from the same origin as the binary proves the
// download is intact, not that OpenTofu published it.

// engineSourceEnv is the operator's engine-source setting (§6.1), parsed by ParseEngineSource
// (engine_source.go).
const engineSourceEnv = "ALETHIA_ENGINE_SOURCE"

// BakedCosignPath is where the runner image ships the sha256-pinned cosign it verifies its own
// engines with at build time (apps/runner/Dockerfile.base).
const BakedCosignPath = "/usr/local/lib/alethia/cosign"

// cosignMethod is the only verify method the catalog defines.
const cosignMethod = "cosign-keyless"

var (
	// httpGet fetches one release asset. A seam so tests serve fake releases without a network.
	httpGet = defaultHTTPGet
	// lookCosign finds the cosign binary, or returns an error when the runner has none.
	lookCosign = defaultLookCosign
	// verifySums checks sig/cert over sums with cosign; a seam so tests can reject a tampered file
	// without a network or a real cosign.
	verifySums = cosignVerifyBlob
)

// sumsSignature is one release's SUMS file with its detached keyless signature and certificate.
type sumsSignature struct {
	Sums, Sig, Cert []byte
}

// downloadBase returns the URL prefix a version is downloaded from (without the `v<version>`
// segment), and false when this runner's engine source does not allow downloading. The second
// return names the source setting for the refusal text. A mirror is only a transport: whatever the
// base, downloadTofu verifies the SUMS file's signature against the catalog identity. A value that
// does not parse allows nothing (the runner refuses to start on one; this is the fail-closed backstop
// for any other caller).
func downloadBase(cat compat.EngineCatalog) (string, string, bool) {
	src, err := engineSource()
	if err != nil {
		return "", strings.TrimSpace(os.Getenv(engineSourceEnv)), false
	}
	base, ok := src.DownloadBase(cat)
	return base, src.String(), ok
}

// engineSource parses this process's ALETHIA_ENGINE_SOURCE.
func engineSource() (EngineSource, error) {
	return ParseEngineSource(os.Getenv(engineSourceEnv))
}

// signingIdentity is the certificate identity OpenTofu's release workflow signs v with: the
// prefix plus `v<MAJOR.MINOR>`, or plus the pre-release ref for an alpha or beta build. It mirrors
// scripts/verify-opentofu-release.sh exactly.
func signingIdentity(v string, verify compat.EngineVerify) (string, error) {
	if strings.Contains(v, "-alpha") || strings.Contains(v, "-beta") {
		return verify.CertificateIdentityPrefix + verify.PrereleaseRef, nil
	}
	m := majorMinorRe.FindStringSubmatch(v)
	if m == nil {
		return "", fmt.Errorf("cannot derive MAJOR.MINOR from OpenTofu version %q", v)
	}
	return verify.CertificateIdentityPrefix + "v" + m[1], nil
}

// majorMinorRe captures MAJOR.MINOR from an exact version.
var majorMinorRe = regexp.MustCompile(`^(\d+\.\d+)\.\d+`)

// downloadTofu fetches tofu_<v>_<os>_<arch>.zip, tofu_<v>_SHA256SUMS, .sig and .pem from base,
// verifies the SUMS file's keyless cosign signature against the catalog identity for v's minor, then
// the zip's line in the verified SUMS, extracts `tofu`, and renames it into dst atomically: dst either
// does not exist or is a complete binary, never a partially extracted one.
func downloadTofu(ctx context.Context, v, base, dst string, verify compat.EngineVerify) error {
	if verify.Method != cosignMethod {
		return fmt.Errorf("OpenTofu %s cannot be verified: the catalog's verify method %q is not %s", v, verify.Method, cosignMethod)
	}
	identity, err := signingIdentity(v, verify)
	if err != nil {
		return err
	}
	cosign, err := lookCosign()
	if err != nil {
		return fmt.Errorf("OpenTofu %s must be downloaded, and verifying the download needs cosign, which this runner does not have. Install cosign, or use a runner image that bakes %s", v, v)
	}

	rel := fmt.Sprintf("%s/v%s", strings.TrimRight(base, "/"), v)
	sumsName := fmt.Sprintf("tofu_%s_SHA256SUMS", v)
	var sig sumsSignature
	for _, f := range []struct {
		name string
		into *[]byte
	}{{sumsName, &sig.Sums}, {sumsName + ".sig", &sig.Sig}, {sumsName + ".pem", &sig.Cert}} {
		body, err := httpGet(ctx, rel+"/"+f.name)
		if err != nil {
			return fmt.Errorf("OpenTofu %s could not be downloaded: failed to download %s: %w", v, f.name, err)
		}
		*f.into = body
	}

	if err := verifySums(ctx, cosign, sig, identity, verify.CertificateOIDCIssuer); err != nil {
		return fmt.Errorf("OpenTofu %s failed signature verification and was not used: %s", v, firstLine(err.Error()))
	}

	asset := fmt.Sprintf("tofu_%s_%s_%s.zip", v, runtime.GOOS, runtime.GOARCH)
	want, err := sha256For(string(sig.Sums), asset)
	if err != nil {
		return err
	}
	zipBytes, err := httpGet(ctx, rel+"/"+asset)
	if err != nil {
		return fmt.Errorf("OpenTofu %s could not be downloaded: failed to download %s: %w", v, asset, err)
	}
	if got := fmt.Sprintf("%x", sha256.Sum256(zipBytes)); got != want {
		return fmt.Errorf("checksum mismatch for %s: got %s, want %s from the signed SHA256SUMS", asset, got, want)
	}
	return extractTofu(zipBytes, asset, dst)
}

// extractTofu writes the `tofu` entry of a verified release zip to dst (0755) atomically.
func extractTofu(zipBytes []byte, asset, dst string) error {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return fmt.Errorf("failed to open release zip: %w", err)
	}
	for _, f := range zr.File {
		if filepath.Base(f.Name) != "tofu" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		defer rc.Close()
		// Extract through a temp file in dst's OWN directory and rename it into place only
		// after the copy, the chmod and the close have all succeeded. Streaming straight
		// into dst leaves a TRUNCATED executable there whenever the copy dies part-way
		// (disk full, a zip CRC mismatch, a killed process), which ensureBinary's cache
		// probe would then hand to terraform-exec forever. The temp file must share dst's
		// directory: os.Rename is only atomic within one filesystem. Two workers downloading
		// the same version at once both end with a complete binary (§5.4).
		tmp, err := os.CreateTemp(filepath.Dir(dst), ".tofu-download-*")
		if err != nil {
			return fmt.Errorf("failed to create temp file for %s: %w", dst, err)
		}
		tmpName := tmp.Name()
		defer os.Remove(tmpName) // a no-op once the rename below has consumed it
		_, copyErr := io.Copy(tmp, rc)
		chmodErr := tmp.Chmod(0o755) // CreateTemp makes 0600; the binary must be executable
		closeErr := tmp.Close()
		if err := errors.Join(copyErr, chmodErr, closeErr); err != nil {
			return fmt.Errorf("failed to extract `tofu` from %s: %w", asset, err)
		}
		return os.Rename(tmpName, dst)
	}
	return fmt.Errorf("`tofu` binary not found in %s", asset)
}

// defaultLookCosign returns the image's pinned cosign, else a `cosign` on PATH.
func defaultLookCosign() (string, error) {
	if isExecutableFile(BakedCosignPath) {
		return BakedCosignPath, nil
	}
	return exec.LookPath("cosign")
}

// cosignVerifyTimeout bounds one `cosign verify-blob`, which looks the signature up in the
// transparency log online.
const cosignVerifyTimeout = 2 * time.Minute

// cosignVerifyBlob runs `cosign verify-blob` over the SUMS file with its .sig and .pem, requiring
// the given certificate identity and OIDC issuer, exactly as scripts/verify-opentofu-release.sh
// does. The error carries cosign's own output.
func cosignVerifyBlob(ctx context.Context, cosign string, s sumsSignature, identity, issuer string) error {
	dir, err := os.MkdirTemp("", "tofu-verify-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	sums := filepath.Join(dir, "SHA256SUMS")
	for name, body := range map[string][]byte{sums: s.Sums, sums + ".sig": s.Sig, sums + ".pem": s.Cert} {
		if err := os.WriteFile(name, body, 0o600); err != nil {
			return err
		}
	}
	vctx, cancel := context.WithTimeout(ctx, cosignVerifyTimeout)
	defer cancel()
	cmd := exec.CommandContext(vctx, cosign, "verify-blob",
		"--certificate-identity", identity,
		"--certificate-oidc-issuer", issuer,
		"--signature", sums+".sig",
		"--certificate", sums+".pem",
		sums)
	out, err := cmd.CombinedOutput()
	if err != nil {
		if msg := strings.TrimSpace(errorLine(string(out))); msg != "" {
			return errors.New(msg)
		}
		return err
	}
	return nil
}

// errorLine returns cosign's first line that reads as an error, else its first non-empty line.
func errorLine(out string) string {
	for _, l := range strings.Split(out, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "Error") {
			return strings.TrimSpace(l)
		}
	}
	return firstLine(out)
}

// firstLine returns the first non-empty line of s, trimmed.
func firstLine(s string) string {
	for _, l := range strings.Split(s, "\n") {
		if t := strings.TrimSpace(l); t != "" {
			return t
		}
	}
	return ""
}

// defaultHTTPGet fetches url, failing on any status other than 200.
func defaultHTTPGet(ctx context.Context, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: status %d", url, resp.StatusCode)
	}
	return io.ReadAll(resp.Body)
}

// sha256For returns the checksum for asset from a SHA256SUMS body (lines of
// "<hex>  <filename>", the filename optionally prefixed with `*` for binary mode).
func sha256For(sums, asset string) (string, error) {
	for _, line := range strings.Split(sums, "\n") {
		if fields := strings.Fields(line); len(fields) == 2 && strings.TrimPrefix(fields[1], "*") == asset {
			return fields[0], nil
		}
	}
	return "", fmt.Errorf("no checksum for %s in the signed SHA256SUMS", asset)
}

// downloadEngine is §5.1 step 5: it downloads and verifies v into the engine cache and returns it,
// or returns the step-6 refusal when this runner may not download.
func downloadEngine(ctx context.Context, v string, cat compat.EngineCatalog, catErr error, bakedDir string) (Engine, error) {
	base, source, allowed := downloadBase(cat)
	cacheDir := engineCacheDir()
	if catErr != nil || !allowed || cacheDir == "" {
		return Engine{}, fmt.Errorf("OpenTofu %s is not available on this runner: it is not baked into the image (%s), not in the engine cache, and %s=%s does not allow downloading it. Bake it into the runner image, or set %s to upstream or mirror:<url>", v, bakedDir, engineSourceEnv, source, engineSourceEnv)
	}
	dir := filepath.Join(cacheDir, v)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Engine{}, fmt.Errorf("OpenTofu %s could not be downloaded: the engine cache %s cannot be created: %w", v, dir, err)
	}
	p := filepath.Join(dir, "tofu")
	if err := downloadTofu(ctx, v, base, p, cat.Verify); err != nil {
		return Engine{}, err
	}
	eng := Engine{Requested: v, Path: p, Source: EngineSourceDownload}
	if ran, err := probeVersion(ctx, p); err == nil {
		eng.Ran = ran
	}
	return eng, nil
}
