// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"encoding/json"
	"strings"
	"testing"
)

// nodesJSON is a `kubectl get nodes -o json` list: three control-plane nodes (one NotReady, the
// G-HA shape) and one worker.
const nodesJSON = `{"items":[
 {"metadata":{"labels":{"node-role.kubernetes.io/control-plane":""}},"status":{"conditions":[{"type":"Ready","status":"True"}]}},
 {"metadata":{"labels":{"node-role.kubernetes.io/control-plane":""}},"status":{"conditions":[{"type":"Ready","status":"Unknown"}]}},
 {"metadata":{"labels":{"node-role.kubernetes.io/control-plane":""}},"status":{"conditions":[{"type":"Ready","status":"True"}]}},
 {"metadata":{"labels":{"kubernetes.io/os":"linux"}},"status":{"conditions":[{"type":"Ready","status":"True"}]}}
]}`

// TestParseNodeReadiness_CountsControlPlaneNodes: one node list answers both "how many nodes are
// Ready" and "how many control-plane nodes are healthy" — 2 of 3 after one is stopped (#10725).
func TestParseNodeReadiness_CountsControlPlaneNodes(t *testing.T) {
	n, ok := parseNodeReadiness([]byte(nodesJSON))
	if !ok || !n.cpOK {
		t.Fatalf("parse failed: %+v ok=%v", n, ok)
	}
	if n.total != 4 || n.ready != 3 || n.cpTotal != 3 || n.cpReady != 2 {
		t.Errorf("got nodes %d/%d ready, control plane %d/%d ready; want 3/4 and 2/3", n.ready, n.total, n.cpReady, n.cpTotal)
	}
}

// TestProbeDetail_KeepsZeroReadyControlPlaneNodes: 0 Ready control-plane nodes is an answer, so it
// is serialised, while a detail whose node list was not read carries neither key.
func TestProbeDetail_KeepsZeroReadyControlPlaneNodes(t *testing.T) {
	zero, three := 0, 3
	raw, err := json.Marshal(ProbeDetail{ControlPlaneNodeCount: &three, ReadyControlPlaneNodeCount: &zero})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"readyControlPlaneNodeCount":0`) || !strings.Contains(string(raw), `"controlPlaneNodeCount":3`) {
		t.Errorf("0 of 3 not serialised: %s", raw)
	}
	raw, _ = json.Marshal(ProbeDetail{})
	if strings.Contains(string(raw), "ControlPlane") || strings.Contains(string(raw), "controlPlane") {
		t.Errorf("an unread node list serialised control-plane counts: %s", raw)
	}
}

// TestParseNodeReadiness_Unparseable: a list that is not JSON is not an answer.
func TestParseNodeReadiness_Unparseable(t *testing.T) {
	if _, ok := parseNodeReadiness([]byte("not json")); ok {
		t.Error("unparseable node list read as an answer")
	}
}
