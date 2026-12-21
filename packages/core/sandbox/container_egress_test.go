// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox/egress"
)

// shortWorkDir returns a workdir whose socket path fits a Unix socket (t.TempDir can be long).
func shortWorkDir(t *testing.T) string {
	t.Helper()
	d, err := os.MkdirTemp("", "sb")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(d) })
	return d
}

// TestPerJobEgress_FailsClosedWithoutAPolicy: a per-job-egress stage that carries no policy is
// refused before anything starts, and a no-egress stage needs none.
func TestPerJobEgress_FailsClosedWithoutAPolicy(t *testing.T) {
	c := Container{Runtime: "alethia-no-such-container-cli", Image: "img", Operator: "managed", EgressPerJob: true}
	spec := Spec{Kind: "deploy", JobID: "j", WorkDir: shortWorkDir(t), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	err := c.Run(context.Background(), spec, nil)
	if err == nil || !strings.Contains(err.Error(), "no egress policy") {
		t.Fatalf("want the missing-policy refusal, got %v", err)
	}
	if c.perJobEgress(Spec{NoEgress: true}) {
		t.Error("a no-egress stage gets no proxy")
	}
}

// TestPerJobEgress_AdmitsUntrustedOnAManagedRunner: per-job egress is egress enforcement, so the
// managed gate lets an untrusted stage past (it then fails only on the missing runtime).
func TestPerJobEgress_AdmitsUntrustedOnAManagedRunner(t *testing.T) {
	c := Container{Runtime: "alethia-no-such-container-cli", Image: "img", Operator: "managed", EgressPerJob: true}
	spec := Spec{
		Kind: "deploy", JobID: "j", WorkDir: shortWorkDir(t), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")},
		Egress: &egress.Policy{Domains: []string{"registry.opentofu.org"}},
	}
	err := c.Run(context.Background(), spec, nil)
	if err == nil || strings.Contains(err.Error(), "egress enforcement") || strings.Contains(err.Error(), "egress policy") {
		t.Fatalf("want past the gate (failing on the runtime), got %v", err)
	}
}

// TestPerJobEgress_NetworkNoneAndSocket: the stage runs with --network none, and the socket the
// backend serves answers as an egress proxy.
func TestPerJobEgress_NetworkNoneAndSocket(t *testing.T) {
	c := Container{Runtime: "docker", Image: "img", Network: "runner-jobs", EgressPerJob: true}
	spec := Spec{Kind: "deploy", JobID: "j", WorkDir: shortWorkDir(t), Egress: &egress.Policy{}}
	args := strings.Join(c.buildArgs(spec, nil), " ")
	if !strings.Contains(args, "--network none") || strings.Contains(args, "runner-jobs") {
		t.Errorf("a per-job-egress stage must run with --network none only: %s", args)
	}

	stop, socket, err := serveJobEgress(spec)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	conn, err := net.Dial("unix", socket)
	if err != nil {
		t.Fatalf("the egress socket does not answer: %v", err)
	}
	defer conn.Close()
	_, _ = conn.Write([]byte("CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n"))
	buf := make([]byte, 64)
	n, _ := conn.Read(buf)
	if !strings.Contains(string(buf[:n]), "403") {
		t.Errorf("an address the policy does not hold must be refused, got %q", buf[:n])
	}
}

// TestServeJobEgress_RefusesWhatItCannotServe: a socket path past the Unix limit, and a workdir the
// socket cannot be created in, are refusals, not a stage without a proxy.
func TestServeJobEgress_RefusesWhatItCannotServe(t *testing.T) {
	long := Spec{WorkDir: "/" + strings.Repeat("d", 120), Egress: &egress.Policy{}}
	if _, _, err := serveJobEgress(long); err == nil || !strings.Contains(err.Error(), "Unix socket allows") {
		t.Errorf("want the socket-length refusal, got %v", err)
	}
	missing := Spec{WorkDir: "/no-such-dir-for-egress", Egress: &egress.Policy{}}
	if _, _, err := serveJobEgress(missing); err == nil || !strings.Contains(err.Error(), "listen on the egress socket") {
		t.Errorf("want the listen refusal, got %v", err)
	}
}

// TestServeJobNetwork_ConsoleForward: a policy with a loopback console gets a second socket that
// carries bytes to exactly that address, and the stage env names it.
func TestServeJobNetwork_ConsoleForward(t *testing.T) {
	console := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("console says hi"))
	}))
	defer console.Close()
	target := strings.TrimPrefix(console.URL, "http://")
	spec := Spec{WorkDir: shortWorkDir(t), Egress: &egress.Policy{ConsoleLoopback: target}}
	stop, _, env, err := serveJobNetwork(spec)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	var sock string
	for _, kv := range env {
		if strings.HasPrefix(kv, EnvConsoleSocket+"=") {
			sock = strings.TrimPrefix(kv, EnvConsoleSocket+"=")
		}
	}
	if sock == "" || !strings.Contains(strings.Join(env, " "), EnvConsoleForward+"="+target) {
		t.Fatalf("stage env lacks the console forward: %v", env)
	}
	conn, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, _ = conn.Write([]byte("GET / HTTP/1.1\r\nHost: console\r\nConnection: close\r\n\r\n"))
	b, _ := io.ReadAll(conn)
	if !strings.Contains(string(b), "console says hi") {
		t.Fatalf("console forward answered %q", b)
	}
}

// TestServeJobNetwork_ConsoleSocketFailureStopsTheProxy: when the console socket cannot be created
// the stage does not run, and the egress socket already started is torn down.
func TestServeJobNetwork_ConsoleSocketFailureStopsTheProxy(t *testing.T) {
	dir := shortWorkDir(t)
	blocker := filepath.Join(dir, "console.sock")
	if err := os.MkdirAll(filepath.Join(blocker, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	_, _, _, err := serveJobNetwork(Spec{WorkDir: dir, Egress: &egress.Policy{ConsoleLoopback: "127.0.0.1:1"}})
	if err == nil || !strings.Contains(err.Error(), "console socket") {
		t.Fatalf("want the console-socket refusal, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "egress.sock")); !os.IsNotExist(statErr) {
		t.Errorf("the egress socket must be removed when the stage cannot start: %v", statErr)
	}
}
