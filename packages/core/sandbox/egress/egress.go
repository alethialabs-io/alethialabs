// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package egress is the per-job egress proxy of the container sandbox's per-job mode
// (docs/design/hosted-runner-egress.md, step 2).
//
// A job container in that mode has no network of its own (`--network none`). Its one way out is a
// Unix socket in its workdir, on which the runner serves this proxy for that job alone. Inside the
// container the stage forwards 127.0.0.1:3128 to the socket (Forward) and points HTTP_PROXY and
// HTTPS_PROXY at it, so every tool that honours proxy settings reaches the network through here,
// and a process that ignores them reaches nothing.
//
// The proxy serves HTTP CONNECT and plain absolute-form HTTP requests. A destination is admitted when
//   - it is a name the job's Policy allows, on an allowed port, and EVERY address the name resolves
//     to is public; the connection goes to an address that was checked, never to a re-resolution; or
//   - it is an IP:port the Policy lists, or one Policy.Admit accepts (a cluster endpoint the job
//     created, checked by the runner against the job's own state), and the address is public.
//
// Every refusal is reported through Server.Log with its reason, so a missing allowlist entry is
// diagnosable from the job's log.
package egress

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/netaddr"
)

// DefaultDomainPorts are the ports a domain destination may use when Policy.DomainPorts is empty.
var DefaultDomainPorts = []uint16{443, 80}

// Policy is what one job may reach.
type Policy struct {
	// Domains admits names: an entry "example.com" admits exactly that name; ".example.com" admits
	// that name and every name under it.
	Domains []string
	// DomainPorts are the ports a name may be reached on (DefaultDomainPorts when empty).
	DomainPorts []uint16
	// Endpoints admits exact public IP:port pairs — a cluster's API and Talos endpoints that are
	// addresses, not names.
	Endpoints []netip.AddrPort
	// Admit, when set, is asked about an IP:port the Policy does not list. It is how a stage reaches
	// an endpoint it created during the job; the runner answers from the job's own state.
	Admit func(ctx context.Context, ap netip.AddrPort) bool
	// ConsoleLoopback is the console's host:port when the runner reaches it on a loopback address
	// (a console on the same host: a development or test control plane). HTTP clients never send a
	// loopback request through a proxy, so the job reaches it on the same address inside its
	// container, carried over a second socket straight to this address (ServeTCP). Empty for a
	// console with a routable address, which the job reaches through the proxy like any host.
	ConsoleLoopback string
}

// Resolver resolves a host name to addresses; *net.Resolver satisfies it.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Server is one job's egress proxy.
type Server struct {
	Policy Policy
	// Resolver defaults to net.DefaultResolver.
	Resolver Resolver
	// Dial defaults to a net.Dialer with a 30-second timeout.
	Dial func(ctx context.Context, network, address string) (net.Conn, error)
	// IsPublic defaults to netaddr.IsPublicUnicast. A test replaces it to use loopback backends.
	IsPublic func(netip.Addr) bool
	// Log receives one line per refusal (and per admission through Policy.Admit). Optional.
	Log func(string)

	mu       sync.Mutex
	admitted map[netip.AddrPort]bool
	srv      *http.Server
}

// ErrRefused wraps every refused destination.
var ErrRefused = errors.New("egress refused")

// Serve serves the proxy on ln until Close. It returns http.ErrServerClosed after Close.
func (s *Server) Serve(ln net.Listener) error {
	s.mu.Lock()
	s.srv = &http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}
	srv := s.srv
	s.mu.Unlock()
	return srv.Serve(ln)
}

// Close stops the proxy and every connection it carries.
func (s *Server) Close() error {
	s.mu.Lock()
	srv := s.srv
	s.mu.Unlock()
	if srv == nil {
		return nil
	}
	return srv.Close()
}

// ServeHTTP handles one proxied request: CONNECT, or an absolute-form HTTP request.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		s.serveConnect(w, r)
		return
	}
	if !r.URL.IsAbs() || r.URL.Host == "" {
		http.Error(w, "this is an egress proxy: send CONNECT or an absolute URL", http.StatusBadRequest)
		return
	}
	s.serveForward(w, r)
}

// serveConnect tunnels a CONNECT to a checked address.
func (s *Server) serveConnect(w http.ResponseWriter, r *http.Request) {
	host, port, err := splitHostPort(r.Host, 443)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	upstream, err := s.DialChecked(r.Context(), host, port)
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		http.Error(w, "connection cannot be hijacked", http.StatusInternalServerError)
		return
	}
	client, buf, err := hj.Hijack()
	if err != nil {
		_ = upstream.Close()
		return
	}
	if _, err := client.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n")); err != nil {
		_ = client.Close()
		_ = upstream.Close()
		return
	}
	// Bytes the client sent after the CONNECT head are already buffered: hand them on first.
	if n := buf.Reader.Buffered(); n > 0 {
		pending, _ := buf.Peek(n)
		if _, err := upstream.Write(pending); err != nil {
			_ = client.Close()
			_ = upstream.Close()
			return
		}
	}
	pipe(client, upstream)
}

// pipe copies both ways until either side closes, then closes both.
func pipe(a, b net.Conn) {
	var once sync.Once
	closeBoth := func() {
		_ = a.Close()
		_ = b.Close()
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); _, _ = io.Copy(a, b); once.Do(closeBoth) }()
	go func() { defer wg.Done(); _, _ = io.Copy(b, a); once.Do(closeBoth) }()
	wg.Wait()
}

// hopHeaders are removed from a forwarded request and response (RFC 9110 §7.6.1).
var hopHeaders = []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"}

// serveForward forwards a plain HTTP request to a checked address.
func (s *Server) serveForward(w http.ResponseWriter, r *http.Request) {
	host, port, err := splitHostPort(r.URL.Host, 80)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !strings.EqualFold(r.URL.Scheme, "http") {
		http.Error(w, "only http:// is forwarded; use CONNECT for https", http.StatusBadRequest)
		return
	}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return s.DialChecked(ctx, host, port)
		},
		DisableKeepAlives: true,
	}
	defer tr.CloseIdleConnections()
	out := r.Clone(r.Context())
	out.RequestURI = ""
	for _, h := range hopHeaders {
		out.Header.Del(h)
	}
	resp, err := tr.RoundTrip(out)
	if err != nil {
		status := http.StatusBadGateway
		if errors.Is(err, ErrRefused) {
			status = http.StatusForbidden
		}
		http.Error(w, err.Error(), status)
		return
	}
	defer resp.Body.Close()
	for _, h := range hopHeaders {
		resp.Header.Del(h)
	}
	for k, vs := range resp.Header {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

// DialChecked connects to host:port if the Policy admits it, to an address that was checked.
func (s *Server) DialChecked(ctx context.Context, host string, port uint16) (net.Conn, error) {
	ap, err := s.Check(ctx, host, port)
	if err != nil {
		return nil, err
	}
	dial := s.Dial
	if dial == nil {
		dial = (&net.Dialer{Timeout: 30 * time.Second}).DialContext
	}
	return dial(ctx, "tcp", ap.String())
}

// Check decides whether host:port is admitted and returns the address to connect to.
func (s *Server) Check(ctx context.Context, host string, port uint16) (netip.AddrPort, error) {
	h := strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
	if addr, err := netip.ParseAddr(h); err == nil {
		return s.checkAddr(ctx, netip.AddrPortFrom(addr.Unmap().WithZone(""), port))
	}
	if !s.domainAllowed(h) {
		return netip.AddrPort{}, s.refuse("%s is not on this job's egress allowlist", h)
	}
	if !s.portAllowed(port) {
		return netip.AddrPort{}, s.refuse("%s may be reached on port(s) %v, not %d", h, s.domainPorts(), port)
	}
	r := s.Resolver
	if r == nil {
		r = net.DefaultResolver
	}
	rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	addrs, err := r.LookupNetIP(rctx, "ip", h)
	if err != nil || len(addrs) == 0 {
		return netip.AddrPort{}, s.refuse("%s could not be resolved", h)
	}
	for _, a := range addrs {
		if !s.isPublic(a.Unmap().WithZone("")) {
			// Never say what it resolved to: that is the answer a probe would want.
			return netip.AddrPort{}, s.refuse("%s resolves to an address that is not public", h)
		}
	}
	return netip.AddrPortFrom(addrs[0].Unmap().WithZone(""), port), nil
}

// checkAddr admits an IP:port the Policy lists or Policy.Admit accepts, if the address is public.
func (s *Server) checkAddr(ctx context.Context, ap netip.AddrPort) (netip.AddrPort, error) {
	if !s.isPublic(ap.Addr()) {
		return netip.AddrPort{}, s.refuse("%s is not a public address", ap)
	}
	for _, e := range s.Policy.Endpoints {
		if e == ap {
			return ap, nil
		}
	}
	s.mu.Lock()
	ok := s.admitted[ap]
	s.mu.Unlock()
	if ok {
		return ap, nil
	}
	if s.Policy.Admit != nil && s.Policy.Admit(ctx, ap) {
		s.mu.Lock()
		if s.admitted == nil {
			s.admitted = map[netip.AddrPort]bool{}
		}
		s.admitted[ap] = true
		s.mu.Unlock()
		s.log(fmt.Sprintf("egress: admitted %s (found in this job's own state)", ap))
		return ap, nil
	}
	return netip.AddrPort{}, s.refuse("%s is not one of this job's endpoints", ap)
}

// domainAllowed reports whether the Policy admits the name h.
func (s *Server) domainAllowed(h string) bool {
	if h == "" {
		return false
	}
	for _, d := range s.Policy.Domains {
		d = strings.ToLower(strings.TrimSuffix(d, "."))
		if strings.HasPrefix(d, ".") {
			if h == d[1:] || strings.HasSuffix(h, d) {
				return true
			}
		} else if h == d {
			return true
		}
	}
	return false
}

// domainPorts returns the ports a name may be reached on.
func (s *Server) domainPorts() []uint16 {
	if len(s.Policy.DomainPorts) == 0 {
		return DefaultDomainPorts
	}
	return s.Policy.DomainPorts
}

// portAllowed reports whether a name may be reached on port.
func (s *Server) portAllowed(port uint16) bool {
	for _, p := range s.domainPorts() {
		if p == port {
			return true
		}
	}
	return false
}

// isPublic applies the configured address classifier.
func (s *Server) isPublic(a netip.Addr) bool {
	if s.IsPublic != nil {
		return s.IsPublic(a)
	}
	return netaddr.IsPublicUnicast(a)
}

// refuse logs and returns a refusal.
func (s *Server) refuse(format string, args ...any) error {
	msg := fmt.Sprintf(format, args...)
	s.log("egress: refused " + msg)
	return fmt.Errorf("%w: %s", ErrRefused, msg)
}

// log writes one line through Log, when set.
func (s *Server) log(line string) {
	if s.Log != nil {
		s.Log(line)
	}
}

// splitHostPort splits host[:port], defaulting the port.
func splitHostPort(hostport string, def uint16) (string, uint16, error) {
	host, portStr, err := net.SplitHostPort(hostport)
	if err != nil {
		// No port in the authority.
		return hostport, def, nil
	}
	p, err := strconv.ParseUint(portStr, 10, 16)
	if err != nil || p == 0 {
		return "", 0, fmt.Errorf("invalid port in %q", hostport)
	}
	return host, uint16(p), nil
}
