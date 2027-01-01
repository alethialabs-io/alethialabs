// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import "testing"

// goldenExposureJSON builds a kubectl listing: web's Ingress (class, tls, group) and the Services.
func goldenExposureJSON(class, tlsHost, group, extra string) []byte {
	ann := `{}`
	if group != "" {
		ann = `{"alb.ingress.kubernetes.io/group.name":"` + group + `"}`
	}
	tls := `[]`
	if tlsHost != "" {
		tls = `[{"hosts":["` + tlsHost + `"],"secretName":"web-tls"}]`
	}
	return []byte(`{"items":[
	 {"kind":"Ingress","metadata":{"name":"web","annotations":` + ann + `},"spec":{"ingressClassName":"` + class + `","rules":[{"host":"web.example.com"}],"tls":` + tls + `}},
	 {"kind":"Service","metadata":{"name":"web"},"spec":{"type":"ClusterIP"}},
	 {"kind":"Service","metadata":{"name":"worker"},"spec":{}}` + extra + `
	]}`)
}

// mustExposure parses a listing or fails the test.
func mustExposure(t *testing.T, raw []byte) goldenExposure {
	t.Helper()
	obs, err := parseGoldenExposure(raw)
	if err != nil {
		t.Fatal(err)
	}
	return obs
}

func TestJudgeGoldenExposure(t *testing.T) {
	goldenWantPass(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alb", "", "alethia-0123456789ab", "")), "aws", "web", "example.com"), "G8")
	goldenWantPass(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alethia-traefik", "web.example.com", "", "")), "hetzner", "web", "example.com"), "G8")
	goldenWantPass(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alethia-traefik", "web.example.com", "", "")), "azure", "web", "example.com"), "G8")
	goldenWantPass(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("azure-application-gateway", "web.example.com", "", "")), "azure", "web", "example.com"), "G8")

	// A second service exposed: the pre-#10685 renderer's shape.
	other := `,{"kind":"Ingress","metadata":{"name":"worker"},"spec":{"ingressClassName":"alb","rules":[{"host":"worker.example.com"}]}}`
	goldenWantFail(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alb", "", "g", other)), "aws", "web", "example.com"), "G8", "keeps private")

	// A Service reaching past the cluster.
	lb := `,{"kind":"Service","metadata":{"name":"migrate"},"spec":{"type":"LoadBalancer"}}`
	goldenWantFail(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alb", "", "g", lb)), "aws", "web", "example.com"), "G8", "not ClusterIP")

	goldenWantFail(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alb", "", "", "")), "aws", "web", "example.com"), "G8", "shared ALB group")
	goldenWantFail(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alethia-traefik", "", "", "")), "hetzner", "web", "example.com"), "G8", "no TLS")
	goldenWantFail(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("nginx", "web.example.com", "", "")), "hetzner", "web", "example.com"), "G8", "names class")
	goldenWantFail(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("alb", "", "g", "")), "aws", "api", "example.com"), "G8", "no Ingress answers api.example.com")
	goldenWantFail(t, judgeGoldenExposure(mustExposure(t, goldenExposureJSON("gce", "", "", "")), "gcp", "web", "example.com"), "G8", "not built on gcp")

	if _, err := parseGoldenExposure([]byte("not json")); err == nil {
		t.Fatal("a listing that is not JSON must be refused")
	}
}
