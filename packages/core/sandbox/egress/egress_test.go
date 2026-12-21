// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package egress

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeResolver answers names from a map.
type fakeResolver map[string][]string

// LookupNetIP resolves host from the map.
func (f fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	var out []netip.Addr
	for _, a := range f[host] {
		out = append(out, netip.MustParseAddr(a))
	}
	if len(out) == 0 {
		return nil, errors.New("no such host")
	}
	return out, nil
}

// testServer builds a Server whose "public" addresses are 127.0.0.1 (so httptest backends can stand
// in for the internet) and whose log is captured.
func testServer(p Policy, r Resolver) (*Server, *[]string) {
	var mu sync.Mutex
	var lines []string
	return &Server{
		Policy:   p,
		Resolver: r,
		IsPublic: func(a netip.Addr) bool { return a == netip.MustParseAddr("127.0.0.1") || a.Is4() && a.As4()[0] == 1 },
		Log: func(s string) {
			mu.Lock()
			lines = append(lines, s)
			mu.Unlock()
		},
	}, &lines
}

// TestCheck_Names pins name admission: exact and suffix entries, the port list, and that a name is
// refused when ANY address it resolves to is not public.
func TestCheck_Names(t *testing.T) {
	s, logs := testServer(Policy{Domains: []string{"api.example.com", ".registry.io"}}, fakeResolver{
		"api.example.com":   {"1.2.3.4"},
		"registry.io":       {"1.2.3.5"},
		"a.registry.io":     {"1.2.3.6"},
		"mixed.registry.io": {"1.2.3.7", "10.0.0.1"},
		"evil.example.com":  {"1.2.3.8"},
	})
	ctx := context.Background()
	for host, want := range map[string]string{
		"api.example.com":   "1.2.3.4:443",
		"API.Example.com.":  "1.2.3.4:443",
		"registry.io":       "1.2.3.5:443",
		"a.registry.io":     "1.2.3.6:443",
		"mixed.registry.io": "",
		"evil.example.com":  "",
		"example.com":       "",
	} {
		ap, err := s.Check(ctx, host, 443)
		if want == "" {
			if err == nil || !errors.Is(err, ErrRefused) {
				t.Errorf("%s: want a refusal, got %v", host, ap)
			}
			continue
		}
		if err != nil || ap.String() != want {
			t.Errorf("%s: got %v %v, want %s", host, ap, err, want)
		}
	}
	if _, err := s.Check(ctx, "api.example.com", 22); err == nil {
		t.Error("a name on a port outside DomainPorts must be refused")
	}
	if len(*logs) == 0 {
		t.Error("refusals must be logged")
	}
	for _, l := range *logs {
		if strings.Contains(l, "10.0.0.1") {
			t.Errorf("a refusal names what the host resolved to: %q", l)
		}
	}
}

// TestCheck_Addresses pins IP admission: a listed endpoint, an endpoint Admit accepts (once, then
// remembered), a public address nobody admitted, and a private address even if listed.
func TestCheck_Addresses(t *testing.T) {
	asked := 0
	s, _ := testServer(Policy{
		Endpoints: []netip.AddrPort{netip.MustParseAddrPort("1.9.9.9:6443"), netip.MustParseAddrPort("10.0.0.5:6443")},
		Admit: func(_ context.Context, ap netip.AddrPort) bool {
			if ap == netip.MustParseAddrPort("1.8.8.8:50000") {
				asked++
				return true
			}
			return false
		},
	}, fakeResolver{})
	ctx := context.Background()
	if _, err := s.Check(ctx, "1.9.9.9", 6443); err != nil {
		t.Errorf("a listed endpoint must be admitted: %v", err)
	}
	if _, err := s.Check(ctx, "1.9.9.9", 443); err == nil {
		t.Error("a listed address on another port must be refused")
	}
	if _, err := s.Check(ctx, "10.0.0.5", 6443); err == nil {
		t.Error("a private address must be refused even when listed")
	}
	for i := 0; i < 2; i++ {
		if _, err := s.Check(ctx, "1.8.8.8", 50000); err != nil {
			t.Errorf("an endpoint Admit accepts must be admitted: %v", err)
		}
	}
	if asked != 1 {
		t.Errorf("Admit asked %d times, want once (then remembered)", asked)
	}
	if _, err := s.Check(ctx, "1.7.7.7", 443); err == nil {
		t.Error("a public address nobody admitted must be refused")
	}
	if _, err := s.Check(ctx, "[::ffff:10.0.0.5]", 6443); err == nil {
		t.Error("an IPv4-mapped private address must be refused")
	}
}

// serveOnSocket starts s on a Unix socket in a temp dir and returns its path.
func serveOnSocket(t *testing.T, s *Server) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "eg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "egress.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = s.Serve(ln) }()
	t.Cleanup(func() { _ = s.Close() })
	return sock
}

// TestEndToEnd_ForwardToSocketToBackend drives the whole path a job's tool takes: HTTP proxy on
// 127.0.0.1 (Forward) → the job's Unix socket → the Server → an allowed backend; and a refused
// destination answering 403 without any connection to it.
func TestEndToEnd_ForwardToSocketToBackend(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "hello from the allowed backend")
	}))
	defer backend.Close()
	u, _ := url.Parse(backend.URL)
	_, portStr, _ := net.SplitHostPort(u.Host)
	var port uint16
	_, _ = fmt.Sscan(portStr, &port)

	s, _ := testServer(Policy{Domains: []string{"allowed.test"}, DomainPorts: []uint16{port}}, fakeResolver{"allowed.test": {"127.0.0.1"}})
	sock := serveOnSocket(t, s)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := Forward(ctx, "127.0.0.1:0", sock)
	if err != nil {
		t.Fatal(err)
	}
	proxyURL, _ := url.Parse("http://" + ln.Addr().String())
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}, Timeout: 10 * time.Second}

	// Plain HTTP, absolute form.
	resp, err := client.Get(fmt.Sprintf("http://allowed.test:%d/", port))
	if err != nil {
		t.Fatalf("GET through the proxy: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "allowed backend") {
		t.Fatalf("status %d body %q", resp.StatusCode, body)
	}

	// CONNECT tunnel.
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "CONNECT allowed.test:%d HTTP/1.1\r\nHost: allowed.test:%d\r\n\r\nGET / HTTP/1.1\r\nHost: allowed.test\r\nConnection: close\r\n\r\n", port, port)
	br := bufio.NewReader(conn)
	cr, err := http.ReadResponse(br, nil)
	if err != nil || cr.StatusCode != http.StatusOK {
		t.Fatalf("CONNECT: %v %v", cr, err)
	}
	inner, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatalf("tunnelled response: %v", err)
	}
	ib, _ := io.ReadAll(inner.Body)
	if !strings.Contains(string(ib), "allowed backend") {
		t.Fatalf("tunnelled body %q", ib)
	}

	// Refused: a name not on the list.
	resp, err = client.Get(fmt.Sprintf("http://other.test:%d/", port))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("a refused destination answered %d, want 403", resp.StatusCode)
	}
}

// TestServeHTTP_RejectsAnOriginFormRequest: the proxy is not a web server.
func TestServeHTTP_RejectsAnOriginFormRequest(t *testing.T) {
	s, _ := testServer(Policy{}, fakeResolver{})
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status %d, want 400", rec.Code)
	}
}

// TestProxied: the proxied-stage setting counts only inside a re-executed stage, and only the
// loopback proxy address is the proxy dial.
func TestProxied(t *testing.T) {
	t.Setenv(ProxiedEnv, "1")
	t.Setenv("ALETHIA_RUNNER_EXEC_STAGE", "")
	if Proxied() || IsProxyDial(LoopbackProxyAddr) {
		t.Error("outside a stage the setting must change nothing")
	}
	t.Setenv("ALETHIA_RUNNER_EXEC_STAGE", "1")
	if !Proxied() || !IsProxyDial(LoopbackProxyAddr) {
		t.Error("inside a stage with the setting, the loopback proxy is the proxy dial")
	}
	if IsProxyDial("127.0.0.1:8080") || IsProxyDial("169.254.169.254:80") {
		t.Error("no other address is the proxy dial")
	}
}
