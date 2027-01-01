// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package k8s

import "testing"

// TestCountReadyControlPlaneNodes counts only nodes carrying the control-plane role label, and of
// those only the ones whose Ready condition is True (#10725: "2 of 3 control-plane nodes healthy").
func TestCountReadyControlPlaneNodes(t *testing.T) {
	raw := []byte(`{"items":[
	  {"metadata":{"labels":{"node-role.kubernetes.io/control-plane":""}},"status":{"conditions":[{"type":"MemoryPressure","status":"False"},{"type":"Ready","status":"True"}]}},
	  {"metadata":{"labels":{"node-role.kubernetes.io/control-plane":""}},"status":{"conditions":[{"type":"Ready","status":"True"}]}},
	  {"metadata":{"labels":{"node-role.kubernetes.io/control-plane":""}},"status":{"conditions":[{"type":"Ready","status":"Unknown"}]}},
	  {"metadata":{"labels":{"pool":"workers"}},"status":{"conditions":[{"type":"Ready","status":"True"}]}},
	  {"metadata":{},"status":{}}
	]}`)
	ready, total, err := CountReadyControlPlaneNodes(raw)
	if err != nil {
		t.Fatal(err)
	}
	if ready != 2 || total != 3 {
		t.Errorf("got %d of %d, want 2 of 3", ready, total)
	}
	if ready, total, err := CountReadyControlPlaneNodes([]byte(`{"items":[]}`)); err != nil || ready != 0 || total != 0 {
		t.Errorf("empty list: got %d of %d, %v", ready, total, err)
	}
	if _, _, err := CountReadyControlPlaneNodes([]byte(`not json`)); err == nil {
		t.Error("unparseable input must be an error")
	}
}
