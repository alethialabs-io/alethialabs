// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"fmt"
	"net"
	"net/url"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
)

// The operator's engine source (docs/design/iac-engine-selection.md §6.1): where a version the runner
// neither bakes nor caches may be downloaded from. The runner reads it once at start-up and refuses to
// boot on an invalid value; the download path parses it again, so a value the runner never validated
// (a direct caller of this package) fails closed instead of downloading from somewhere unintended.
//
// A mirror is a transport, not a trust root: a download from it is verified exactly like one from
// upstream, by the SHA256SUMS file's keyless cosign signature against the catalog's identity for the
// version's minor (download.go). A mirror that serves a different binary fails that check.

// Engine source kinds.
const (
	// EngineSourceKindUpstream downloads from the catalog's release_base_url. The default.
	EngineSourceKindUpstream = "upstream"
	// EngineSourceKindMirror downloads from an operator's mirror, with the same asset names.
	EngineSourceKindMirror = "mirror"
	// EngineSourceKindBakedOnly never downloads and never reads the engine cache: the only engines
	// are the ones baked into the image.
	EngineSourceKindBakedOnly = "baked-only"
)

// mirrorPrefix introduces a mirror base URL in ALETHIA_ENGINE_SOURCE.
const mirrorPrefix = "mirror:"

// EngineSource is the parsed ALETHIA_ENGINE_SOURCE.
type EngineSource struct {
	Kind      string // "upstream" | "mirror" | "baked-only"
	MirrorURL string // set only for Kind == "mirror"
}

// ParseEngineSource parses the setting; "" means upstream. Surrounding whitespace is ignored. A mirror
// URL must be https (http only for a loopback host, for tests), name a host, and carry no credentials,
// query or fragment: the URL is printed in refusals and logs, and asset paths are appended to it. A
// trailing slash is dropped.
func ParseEngineSource(raw string) (EngineSource, error) {
	invalid := fmt.Errorf("%s=%q is not valid. Use upstream, baked-only, or mirror:<https URL>.", engineSourceEnv, raw)
	v := strings.TrimSpace(raw)
	switch {
	case v == "" || v == EngineSourceKindUpstream:
		return EngineSource{Kind: EngineSourceKindUpstream}, nil
	case v == EngineSourceKindBakedOnly:
		return EngineSource{Kind: EngineSourceKindBakedOnly}, nil
	case strings.HasPrefix(v, mirrorPrefix):
		base, ok := mirrorBaseURL(strings.TrimPrefix(v, mirrorPrefix))
		if !ok {
			return EngineSource{}, invalid
		}
		return EngineSource{Kind: EngineSourceKindMirror, MirrorURL: base}, nil
	default:
		return EngineSource{}, invalid
	}
}

// mirrorBaseURL validates a mirror's base URL and returns it without a trailing slash.
func mirrorBaseURL(raw string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Opaque != "" {
		return "", false
	}
	switch u.Scheme {
	case "https":
	case "http":
		if !isLoopbackHost(u.Hostname()) {
			return "", false
		}
	default:
		return "", false
	}
	return strings.TrimRight(u.String(), "/"), true
}

// isLoopbackHost reports whether host is localhost or a loopback IP address.
func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// DownloadBase is the URL prefix a version is fetched from, and false when downloads are off. The
// version's assets are under `<prefix>/v<version>/`. Upstream with a catalog that names no release
// base cannot download either.
func (s EngineSource) DownloadBase(catalog compat.EngineCatalog) (string, bool) {
	switch s.Kind {
	case EngineSourceKindUpstream:
		base := strings.TrimRight(strings.TrimSpace(catalog.ReleaseBaseURL), "/")
		return base, base != ""
	case EngineSourceKindMirror:
		return s.MirrorURL, s.MirrorURL != ""
	default:
		return "", false
	}
}

// ReadsCache reports whether the engine cache may supply a binary: every source but baked-only.
func (s EngineSource) ReadsCache() bool {
	return s.Kind != EngineSourceKindBakedOnly
}

// String renders the source as the setting's value, for refusal texts and logs.
func (s EngineSource) String() string {
	if s.Kind == EngineSourceKindMirror {
		return mirrorPrefix + s.MirrorURL
	}
	return s.Kind
}
