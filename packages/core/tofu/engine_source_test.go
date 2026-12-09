// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
)

// TestParseEngineSource covers every ALETHIA_ENGINE_SOURCE value (§6.1): the three kinds, the default,
// and the mirror URLs that are refused.
func TestParseEngineSource(t *testing.T) {
	cat := compat.EngineCatalog{ReleaseBaseURL: "https://github.com/opentofu/opentofu/releases/download/"}
	valid := []struct {
		raw, kind, base, shown string
		downloads, readsCache  bool
	}{
		{"", EngineSourceKindUpstream, "https://github.com/opentofu/opentofu/releases/download", "upstream", true, true},
		{"upstream", EngineSourceKindUpstream, "https://github.com/opentofu/opentofu/releases/download", "upstream", true, true},
		{"  upstream\n", EngineSourceKindUpstream, "https://github.com/opentofu/opentofu/releases/download", "upstream", true, true},
		{"baked-only", EngineSourceKindBakedOnly, "", "baked-only", false, false},
		{"mirror:https://mirror.example/tofu", EngineSourceKindMirror, "https://mirror.example/tofu", "mirror:https://mirror.example/tofu", true, true},
		{"mirror:https://mirror.example:8443/tofu/", EngineSourceKindMirror, "https://mirror.example:8443/tofu", "mirror:https://mirror.example:8443/tofu", true, true},
		{"mirror:http://127.0.0.1:8080", EngineSourceKindMirror, "http://127.0.0.1:8080", "mirror:http://127.0.0.1:8080", true, true},
		{"mirror:http://localhost/x", EngineSourceKindMirror, "http://localhost/x", "mirror:http://localhost/x", true, true},
		{"mirror:http://[::1]:9000/", EngineSourceKindMirror, "http://[::1]:9000", "mirror:http://[::1]:9000", true, true},
	}
	for _, tc := range valid {
		t.Run("valid "+tc.raw, func(t *testing.T) {
			s, err := ParseEngineSource(tc.raw)
			if err != nil {
				t.Fatalf("ParseEngineSource(%q) err = %v", tc.raw, err)
			}
			if s.Kind != tc.kind {
				t.Fatalf("Kind = %q, want %q", s.Kind, tc.kind)
			}
			if tc.kind != EngineSourceKindMirror && s.MirrorURL != "" {
				t.Fatalf("MirrorURL = %q for a %s source, want empty", s.MirrorURL, tc.kind)
			}
			base, ok := s.DownloadBase(cat)
			if base != tc.base || ok != tc.downloads {
				t.Fatalf("DownloadBase = (%q, %v), want (%q, %v)", base, ok, tc.base, tc.downloads)
			}
			if s.ReadsCache() != tc.readsCache {
				t.Fatalf("ReadsCache = %v, want %v", s.ReadsCache(), tc.readsCache)
			}
			if s.String() != tc.shown {
				t.Fatalf("String = %q, want %q", s.String(), tc.shown)
			}
		})
	}

	invalid := []string{
		"Upstream",
		"baked",
		"offline",
		"mirror:",
		"mirror:mirror.example/tofu",
		"mirror:ftp://mirror.example/tofu",
		"mirror:http://mirror.example/tofu", // plain http off loopback
		"mirror:http://10.0.0.5/tofu",       // a private address is not loopback
		"mirror:https://user:pw@mirror.example/tofu",
		"mirror:https://mirror.example/tofu?token=x",
		"mirror:https://mirror.example/tofu#frag",
		"mirror:https:///tofu",
		"https://mirror.example/tofu",
	}
	for _, raw := range invalid {
		t.Run("invalid "+raw, func(t *testing.T) {
			_, err := ParseEngineSource(raw)
			want := `ALETHIA_ENGINE_SOURCE="` + raw + `" is not valid. Use upstream, baked-only, or mirror:<https URL>.`
			if err == nil || err.Error() != want {
				t.Fatalf("ParseEngineSource(%q) err = %v, want %q", raw, err, want)
			}
		})
	}
}

// TestEngineSource_DownloadBaseWithoutReleaseBase: upstream cannot download when the catalog names no
// release base, and a mirror does not read the catalog's base at all.
func TestEngineSource_DownloadBaseWithoutReleaseBase(t *testing.T) {
	if base, ok := (EngineSource{Kind: EngineSourceKindUpstream}).DownloadBase(compat.EngineCatalog{}); ok || base != "" {
		t.Fatalf("upstream DownloadBase with no release base = (%q, %v), want (\"\", false)", base, ok)
	}
	m := EngineSource{Kind: EngineSourceKindMirror, MirrorURL: "https://mirror.example"}
	if base, ok := m.DownloadBase(compat.EngineCatalog{}); !ok || base != "https://mirror.example" {
		t.Fatalf("mirror DownloadBase = (%q, %v), want the mirror", base, ok)
	}
	if base, ok := (EngineSource{}).DownloadBase(compat.EngineCatalog{ReleaseBaseURL: "https://x"}); ok || base != "" {
		t.Fatalf("zero EngineSource DownloadBase = (%q, %v), want downloads off", base, ok)
	}
}
