// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// renderedIngress is the part of a rendered Ingress these tests read.
type renderedIngress struct {
	Metadata struct {
		Name        string            `yaml:"name"`
		Annotations map[string]string `yaml:"annotations"`
	} `yaml:"metadata"`
	Spec struct {
		IngressClassName string `yaml:"ingressClassName"`
		TLS              []struct {
			Hosts      []string `yaml:"hosts"`
			SecretName string   `yaml:"secretName"`
		} `yaml:"tls"`
		Rules []struct {
			Host string `yaml:"host"`
		} `yaml:"rules"`
	} `yaml:"spec"`
}

// renderedService is the part of a rendered Service these tests read.
type renderedService struct {
	Spec struct {
		Type string `yaml:"type"`
	} `yaml:"spec"`
}

// publicSvc is a built deployment named name, with the given switch and hostname.
func publicSvc(name string, public *bool, hostname string) types.ProjectServiceConfig {
	return types.ProjectServiceConfig{
		Name:     name,
		Source:   types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/" + name + ":1"},
		Ports:    []types.ServicePort{{ContainerPort: 8080}},
		Public:   public,
		Hostname: hostname,
	}
}

// renderDocs renders services under opts and returns, per object name, the decoded Ingress (if any)
// and Service, plus the skipped list.
func renderDocs(t *testing.T, services []types.ProjectServiceConfig, opts Options) (map[string]renderedIngress, map[string]renderedService, []string) {
	t.Helper()
	apps, skipped, _ := FromServices(services, opts)
	ings := map[string]renderedIngress{}
	svcs := map[string]renderedService{}
	for _, a := range apps {
		out, err := RenderApp(a)
		if err != nil {
			t.Fatalf("render %s: %v", a.Name, err)
		}
		dec := yaml.NewDecoder(strings.NewReader(out))
		for {
			var node yaml.Node
			if err := dec.Decode(&node); err != nil {
				if errors.Is(err, io.EOF) {
					break
				}
				t.Fatalf("decode %s: %v", a.Name, err)
			}
			var head struct {
				Kind string `yaml:"kind"`
			}
			if err := node.Decode(&head); err != nil {
				t.Fatal(err)
			}
			switch head.Kind {
			case "Ingress":
				var ing renderedIngress
				if err := node.Decode(&ing); err != nil {
					t.Fatal(err)
				}
				ings[a.Name] = ing
			case "Service":
				var svc renderedService
				if err := node.Decode(&svc); err != nil {
					t.Fatal(err)
				}
				svcs[a.Name] = svc
			}
		}
	}
	return ings, svcs, skipped
}

// TestPublicIngress_PrivateServiceHasNoIngress checks SL-D19: a service switched private renders no
// Ingress and keeps a ClusterIP Service even though the environment has a domain, on every cloud.
func TestPublicIngress_PrivateServiceHasNoIngress(t *testing.T) {
	for _, p := range []string{providerAWS, providerAzure, providerHetzner, providerGCP, ""} {
		ings, svcs, skipped := renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", boolPtr(false), "")},
			Options{Namespace: "default", Domain: "example.com", Provider: p, IngressGroup: "alethia-0123456789ab"})
		if len(ings) != 0 {
			t.Errorf("%q: a private service must render no Ingress, got %+v", p, ings)
		}
		svc, ok := svcs["api"]
		if !ok {
			t.Fatalf("%q: the Service is missing", p)
		}
		if svc.Spec.Type != "" && svc.Spec.Type != "ClusterIP" {
			t.Errorf("%q: a private service's Service must be ClusterIP, got %q", p, svc.Spec.Type)
		}
		if len(skipped) != 0 {
			t.Errorf("%q: a private service is not a warning: %v", p, skipped)
		}
	}
}

// TestPublicIngress_PerCloud pins the exact class, annotations and TLS of a public service's Ingress
// on each cloud #10685 builds for.
func TestPublicIngress_PerCloud(t *testing.T) {
	const arn = "arn:aws:acm:us-east-1:556074788436:certificate/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0"
	traefik := map[string]string{
		"cert-manager.io/cluster-issuer":                   "letsencrypt-prod",
		"traefik.ingress.kubernetes.io/router.entrypoints": "websecure",
		"traefik.ingress.kubernetes.io/router.tls":         "true",
	}
	cases := []struct {
		name      string
		opts      Options
		class     string
		ann       map[string]string
		tlsSecret string
	}{
		{"aws with a group and a certificate", Options{Provider: providerAWS, IngressGroup: "alethia-0123456789ab", Outputs: map[string]string{"acm_certificate_arn": arn}},
			"alb", map[string]string{
				"alb.ingress.kubernetes.io/scheme":          "internet-facing",
				"alb.ingress.kubernetes.io/target-type":     "ip",
				"alb.ingress.kubernetes.io/listen-ports":    `[{"HTTP":80},{"HTTPS":443}]`,
				"alb.ingress.kubernetes.io/certificate-arn": arn,
				"alb.ingress.kubernetes.io/ssl-redirect":    "443",
				"alb.ingress.kubernetes.io/group.name":      "alethia-0123456789ab",
				"alb.ingress.kubernetes.io/group.order":     "10",
			}, ""},
		{"aws with no group keeps one ALB per Ingress", Options{Provider: providerAWS},
			"alb", map[string]string{
				"alb.ingress.kubernetes.io/scheme":       "internet-facing",
				"alb.ingress.kubernetes.io/target-type":  "ip",
				"alb.ingress.kubernetes.io/listen-ports": `[{"HTTP":80}]`,
			}, ""},
		{"aws with a malformed group writes none", Options{Provider: providerAWS, IngressGroup: "Bad Group\n x: 1"},
			"alb", map[string]string{
				"alb.ingress.kubernetes.io/scheme":       "internet-facing",
				"alb.ingress.kubernetes.io/target-type":  "ip",
				"alb.ingress.kubernetes.io/listen-ports": `[{"HTTP":80}]`,
			}, ""},
		{"azure with an Application Gateway", Options{Provider: providerAzure, Outputs: map[string]string{AzureAppGatewayOutput: "agw-acme"}},
			"azure-application-gateway", map[string]string{"cert-manager.io/cluster-issuer": "letsencrypt-prod"}, "api-tls"},
		{"azure without an Application Gateway", Options{Provider: providerAzure},
			"alethia-traefik", traefik, "api-tls"},
		{"hetzner", Options{Provider: providerHetzner},
			"alethia-traefik", traefik, "api-tls"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.opts.Namespace, tc.opts.Domain = "default", "example.com"
			ings, _, skipped := renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", boolPtr(true), "")}, tc.opts)
			ing, ok := ings["api"]
			if !ok {
				t.Fatalf("a public service must render an Ingress (skipped %v)", skipped)
			}
			if ing.Spec.IngressClassName != tc.class {
				t.Errorf("class = %q, want %q", ing.Spec.IngressClassName, tc.class)
			}
			if !reflect.DeepEqual(ing.Metadata.Annotations, tc.ann) {
				t.Errorf("annotations = %v\nwant %v", ing.Metadata.Annotations, tc.ann)
			}
			if len(ing.Spec.Rules) != 1 || ing.Spec.Rules[0].Host != "api.example.com" {
				t.Errorf("rules = %+v, want one at api.example.com", ing.Spec.Rules)
			}
			if tc.tlsSecret == "" {
				if len(ing.Spec.TLS) != 0 {
					t.Errorf("no spec.tls expected, got %+v", ing.Spec.TLS)
				}
				return
			}
			if len(ing.Spec.TLS) != 1 || ing.Spec.TLS[0].SecretName != tc.tlsSecret ||
				!reflect.DeepEqual(ing.Spec.TLS[0].Hosts, []string{"api.example.com"}) {
				t.Errorf("tls = %+v, want hosts [api.example.com] secret %s", ing.Spec.TLS, tc.tlsSecret)
			}
		})
	}
}

// TestPublicIngress_UnbuiltCloudsUnchanged checks that gcp and alibaba keep today's Ingress, with no
// class, annotations or TLS, for a service switched public.
func TestPublicIngress_UnbuiltCloudsUnchanged(t *testing.T) {
	for _, p := range []string{providerGCP, "alibaba"} {
		ings, _, _ := renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", boolPtr(true), "")},
			Options{Namespace: "default", Domain: "example.com", Provider: p})
		ing := ings["api"]
		if ing.Spec.IngressClassName != "" || len(ing.Metadata.Annotations) != 0 || len(ing.Spec.TLS) != 0 {
			t.Errorf("%s: want the unchanged Ingress, got %+v", p, ing)
		}
	}
}

// TestPublicIngress_LegacySnapshot checks that a service with no public switch follows today's rule:
// an Ingress exactly when the environment has a domain, and no warning either way.
func TestPublicIngress_LegacySnapshot(t *testing.T) {
	ings, _, skipped := renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", nil, "")},
		Options{Namespace: "default", Domain: "example.com", Provider: providerHetzner})
	if _, ok := ings["api"]; !ok || len(skipped) != 0 {
		t.Errorf("with a domain: want an Ingress and no warning, got %v / %v", ings, skipped)
	}
	ings, _, skipped = renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", nil, "")},
		Options{Namespace: "default", Provider: providerHetzner})
	if len(ings) != 0 || len(skipped) != 0 {
		t.Errorf("without a domain: want no Ingress and no warning, got %v / %v", ings, skipped)
	}
}

// TestPublicIngress_HostnameOverride checks that a hostname replaces the service name as the label,
// in the rule and in the TLS hosts, while the objects keep the service's name.
func TestPublicIngress_HostnameOverride(t *testing.T) {
	ings, _, skipped := renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", boolPtr(true), "www")},
		Options{Namespace: "default", Domain: "example.com", Provider: providerHetzner})
	ing, ok := ings["api"]
	if !ok || len(skipped) != 0 {
		t.Fatalf("want an Ingress and no warning, got %v / %v", ings, skipped)
	}
	if ing.Metadata.Name != "api" || ing.Spec.Rules[0].Host != "www.example.com" ||
		!reflect.DeepEqual(ing.Spec.TLS[0].Hosts, []string{"www.example.com"}) || ing.Spec.TLS[0].SecretName != "api-tls" {
		t.Errorf("want Ingress api at www.example.com with secret api-tls, got %+v", ing)
	}
}

// TestPublicIngress_HostnameNotALabel checks that a hostname that is not one DNS label (a dot, an
// uppercase letter, a wildcard) renders no Ingress and says why; nothing can reach outside the domain.
func TestPublicIngress_HostnameNotALabel(t *testing.T) {
	for _, h := range []string{"a.b", "WWW", "*", "-x", strings.Repeat("a", 64), "x\"\n  evil: 1"} {
		ings, _, skipped := renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", boolPtr(true), h)},
			Options{Namespace: "default", Domain: "example.com", Provider: providerAWS})
		if len(ings) != 0 {
			t.Errorf("hostname %q: want no Ingress, got %+v", h, ings)
		}
		if len(skipped) != 1 || !strings.Contains(skipped[0], "is not one DNS label") {
			t.Errorf("hostname %q: want one warning, got %v", h, skipped)
		}
	}
}

// TestPublicIngress_DuplicateHostRefused checks that two public services resolving to one host both
// go without an Ingress, with one warning naming both, while an unrelated public service is unaffected.
func TestPublicIngress_DuplicateHostRefused(t *testing.T) {
	ings, _, skipped := renderDocs(t, []types.ProjectServiceConfig{
		publicSvc("web", boolPtr(true), ""),
		publicSvc("site", boolPtr(true), "web"),
		publicSvc("api", boolPtr(true), ""),
	}, Options{Namespace: "default", Domain: "example.com", Provider: providerAWS, IngressGroup: "g"})
	if _, ok := ings["web"]; ok {
		t.Error("web must not get an Ingress: site claims the same host")
	}
	if _, ok := ings["site"]; ok {
		t.Error("site must not get an Ingress: web claims the same host")
	}
	if _, ok := ings["api"]; !ok {
		t.Error("api is unaffected and must keep its Ingress")
	}
	if len(skipped) != 1 || !strings.Contains(skipped[0], `"web", "site"`) || !strings.Contains(skipped[0], "web.example.com") {
		t.Errorf("want one warning naming both services and the host, got %v", skipped)
	}
}

// TestPublicIngress_PublicWithoutDomainWarns checks that a service switched public in an environment
// with no domain renders no Ingress and says so.
func TestPublicIngress_PublicWithoutDomainWarns(t *testing.T) {
	ings, _, skipped := renderDocs(t, []types.ProjectServiceConfig{publicSvc("api", boolPtr(true), "")},
		Options{Namespace: "default", Provider: providerAzure})
	if len(ings) != 0 {
		t.Errorf("want no Ingress, got %+v", ings)
	}
	if len(skipped) != 1 || !strings.HasPrefix(skipped[0], "api: ") || !strings.Contains(skipped[0], "no domain") {
		t.Errorf("want one warning about the missing domain, got %v", skipped)
	}
}

// TestPublicIngress_JobsGetNoIngress checks that a job or cron job switched public gets no Ingress
// and no warning: it serves no traffic.
func TestPublicIngress_JobsGetNoIngress(t *testing.T) {
	job := publicSvc("migrate", boolPtr(true), "")
	job.Type = types.ServiceWorkloadTypeJob
	ings, _, skipped := renderDocs(t, []types.ProjectServiceConfig{job}, Options{Namespace: "default", Domain: "example.com", Provider: providerHetzner})
	if len(ings) != 0 || len(skipped) != 0 {
		t.Errorf("want neither an Ingress nor a warning, got %v / %v", ings, skipped)
	}
}

// TestPublicIngress_GroupOrderStable checks that group.order follows each public service's object
// name, not the order the design lists them in, skips private services, and steps by 10.
func TestPublicIngress_GroupOrderStable(t *testing.T) {
	want := map[string]string{"alpha": "10", "beta": "20", "gamma": "30"}
	lists := [][]types.ProjectServiceConfig{
		{publicSvc("gamma", boolPtr(true), ""), publicSvc("alpha", boolPtr(true), ""), publicSvc("hidden", boolPtr(false), ""), publicSvc("beta", nil, "")},
		{publicSvc("beta", nil, ""), publicSvc("hidden", boolPtr(false), ""), publicSvc("gamma", boolPtr(true), ""), publicSvc("alpha", boolPtr(true), "")},
	}
	for i, list := range lists {
		ings, _, _ := renderDocs(t, list, Options{Namespace: "default", Domain: "example.com", Provider: providerAWS, IngressGroup: "alethia-0123456789ab"})
		got := map[string]string{}
		for name, ing := range ings {
			got[name] = ing.Metadata.Annotations["alb.ingress.kubernetes.io/group.order"]
			if g := ing.Metadata.Annotations["alb.ingress.kubernetes.io/group.name"]; g != "alethia-0123456789ab" {
				t.Errorf("list %d: %s group.name = %q", i, name, g)
			}
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("list %d: group.order = %v, want %v", i, got, want)
		}
	}
}

// TestPublicIngress_GroupOrderCapped checks that the order never leaves the controller's range.
func TestPublicIngress_GroupOrderCapped(t *testing.T) {
	var svcs []types.ProjectServiceConfig
	for i := 0; i < 105; i++ {
		svcs = append(svcs, publicSvc(fmt.Sprintf("s%03d", i), boolPtr(true), ""))
	}
	plan, _ := planIngresses(svcs, "example.com")
	for _, p := range plan {
		if p.order < 10 || p.order > 1000 {
			t.Fatalf("order %d is outside 10..1000", p.order)
		}
	}
	if PublicIngressCount(svcs, "example.com") != 105 {
		t.Errorf("PublicIngressCount = %d, want 105", PublicIngressCount(svcs, "example.com"))
	}
}

// TestPublicIngressCount checks the count argocd reads: public long-running services with a domain,
// minus those refused for a shared host.
func TestPublicIngressCount(t *testing.T) {
	job := publicSvc("migrate", boolPtr(true), "")
	job.Type = types.ServiceWorkloadTypeJob
	svcs := []types.ProjectServiceConfig{
		publicSvc("a", nil, ""), publicSvc("b", boolPtr(false), ""), job,
		publicSvc("c", boolPtr(true), "x"), publicSvc("d", boolPtr(true), "x"),
	}
	if got := PublicIngressCount(svcs, "example.com"); got != 1 {
		t.Errorf("with a domain: %d, want 1 (a)", got)
	}
	if got := PublicIngressCount(svcs, ""); got != 0 {
		t.Errorf("without a domain: %d, want 0", got)
	}
}
