// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// stubKarpenterKubectl installs a kubectl that answers `get nodeclaims.karpenter.sh` with answers in
// order (the last repeats), exits with getExit and getErr on a get when getExit is set, and records
// every argv.
func stubKarpenterKubectl(t *testing.T, answers []string, getExit int, getErr string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the stub kubectl is a shell script")
	}
	dir := t.TempDir()
	for i, a := range answers {
		if err := os.WriteFile(filepath.Join(dir, "nc-"+string(rune('0'+i))), []byte(a), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "geterr"), []byte(getErr), 0o600); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\n" +
		"printf '%s\\n' \"$*\" >> " + dir + "/calls\n" +
		"case \"$*\" in\n" +
		"  *'get nodeclaims.karpenter.sh'*)\n" +
		"    if [ " + string(rune('0'+getExit)) + " -ne 0 ]; then cat " + dir + "/geterr >&2; exit " + string(rune('0'+getExit)) + "; fi\n" +
		"    n=$(cat " + dir + "/count 2>/dev/null || echo 0)\n" +
		"    echo $((n+1)) > " + dir + "/count\n" +
		"    f=" + dir + "/nc-$n\n" +
		"    [ -f \"$f\" ] || f=$(ls " + dir + "/nc-* | sort | tail -1)\n" +
		"    cat \"$f\"; exit 0;;\n" +
		"esac\nexit 0\n"
	if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

// karpenterCalls returns the recorded argv lines.
func karpenterCalls(t *testing.T, dir string) string {
	t.Helper()
	b, _ := os.ReadFile(filepath.Join(dir, "calls"))
	return string(b)
}

const oneNodeClaim = `{"items":[{"metadata":{"name":"default-abc"}}]}`

// TestReleaseKarpenterNodes pins the teardown order Karpenter documents (NodePools, then NodeClaims,
// then wait for the claims to go), and the cases where it does nothing.
func TestReleaseKarpenterNodes(t *testing.T) {
	pt, pp := karpenterDrainTimeout, lbReleasePoll
	karpenterDrainTimeout, lbReleasePoll = 3*time.Second, 10*time.Millisecond
	t.Cleanup(func() { karpenterDrainTimeout, lbReleasePoll = pt, pp })

	dir := stubKarpenterKubectl(t, []string{oneNodeClaim, oneNodeClaim, emptyList}, 0, "")
	var buf bytes.Buffer
	if !releaseKarpenterNodes(context.Background(), &buf) {
		t.Fatalf("want the nodes released:\n%s", buf.String())
	}
	calls := karpenterCalls(t, dir)
	pools := strings.Index(calls, "delete nodepools.karpenter.sh")
	claims := strings.Index(calls, "delete nodeclaims.karpenter.sh")
	if pools < 0 || claims < 0 || pools > claims {
		t.Errorf("want the NodePools deleted before the NodeClaims:\n%s", calls)
	}
	if !strings.Contains(buf.String(), "Karpenter's nodes released") {
		t.Errorf("the release must be logged:\n%s", buf.String())
	}

	dir = stubKarpenterKubectl(t, []string{emptyList}, 0, "")
	if !releaseKarpenterNodes(context.Background(), &bytes.Buffer{}) || strings.Contains(karpenterCalls(t, dir), "delete") {
		t.Error("no NodeClaims: nothing may be deleted")
	}

	dir = stubKarpenterKubectl(t, nil, 1, `error: the server doesn't have a resource type "nodeclaims"`)
	if !releaseKarpenterNodes(context.Background(), &bytes.Buffer{}) || strings.Contains(karpenterCalls(t, dir), "delete") {
		t.Error("a cluster without Karpenter: nothing may be deleted")
	}

	stubKarpenterKubectl(t, nil, 1, "Error from server (TooManyRequests): please try again later")
	buf.Reset()
	if releaseKarpenterNodes(context.Background(), &buf) || !strings.Contains(buf.String(), "Could not read") {
		t.Errorf("an unreadable cluster must be reported, not taken for none:\n%s", buf.String())
	}

	karpenterDrainTimeout = 50 * time.Millisecond
	stubKarpenterKubectl(t, []string{oneNodeClaim}, 0, "")
	buf.Reset()
	if releaseKarpenterNodes(context.Background(), &buf) || !strings.Contains(buf.String(), "still present") {
		t.Errorf("a NodeClaim that never goes must be reported after the bounded wait:\n%s", buf.String())
	}
}
