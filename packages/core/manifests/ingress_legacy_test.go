// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestLegacyIngress_LiveHostnameKeepsItsShape: an Ingress the cluster already serves in the
// pre-#10685 shape keeps it for a service the design has not switched, on every cloud that changed.
func TestLegacyIngress_LiveHostnameKeepsItsShape(t *testing.T) {
	legacy := publicSvc("web", nil, "")
	fresh := publicSvc("api", nil, "")
	for _, provider := range []string{"azure", "hetzner"} {
		t.Run(provider, func(t *testing.T) {
			ings, _, _ := renderDocs(t, []types.ProjectServiceConfig{legacy, fresh}, Options{
				Namespace: "apps", Domain: "example.com", Provider: provider, LegacyIngresses: map[string]bool{"web": true},
			})
			web := ings["web"]
			if web.Spec.IngressClassName != "" || len(web.Metadata.Annotations) != 0 || len(web.Spec.TLS) != 0 {
				t.Fatalf("a live legacy Ingress changed shape: %+v", web)
			}
			if ings["api"].Spec.IngressClassName != PlatformTraefikIngressClass {
				t.Fatalf("a new Ingress must take the platform class, got %q", ings["api"].Spec.IngressClassName)
			}
		})
	}
	t.Run("aws", func(t *testing.T) {
		ings, _, _ := renderDocs(t, []types.ProjectServiceConfig{legacy, fresh}, Options{
			Namespace: "apps", Domain: "example.com", Provider: "aws", IngressGroup: "alethia-0123456789ab",
			LegacyIngresses: map[string]bool{"web": true},
		})
		if g := ings["web"].Metadata.Annotations["alb.ingress.kubernetes.io/group.name"]; g != "" {
			t.Fatalf("a live per-service ALB must not join the group, got %q", g)
		}
		if ings["web"].Spec.IngressClassName != "alb" {
			t.Fatalf("the legacy AWS Ingress keeps class alb, got %q", ings["web"].Spec.IngressClassName)
		}
		if g := ings["api"].Metadata.Annotations["alb.ingress.kubernetes.io/group.name"]; g != "alethia-0123456789ab" {
			t.Fatalf("a new Ingress joins the group, got %q", g)
		}
	})
}

// TestLegacyIngress_ExplicitSwitchMoves: setting a hostname (or an explicit public) takes the new shape.
func TestLegacyIngress_ExplicitSwitchMoves(t *testing.T) {
	yes := true
	for _, s := range []types.ProjectServiceConfig{publicSvc("web", nil, "web"), publicSvc("web", &yes, "")} {
		ings, _, _ := renderDocs(t, []types.ProjectServiceConfig{s}, Options{
			Namespace: "apps", Domain: "example.com", Provider: "hetzner", LegacyIngresses: map[string]bool{"web": true},
		})
		if ings["web"].Spec.IngressClassName != PlatformTraefikIngressClass {
			t.Fatalf("an explicitly switched service must move, got %+v", ings["web"])
		}
	}
}

// TestLegacyIngress_UnreadClusterMovesNothing: when the cluster could not be read, no unswitched
// service moves, but an explicitly switched one still does.
func TestLegacyIngress_UnreadClusterMovesNothing(t *testing.T) {
	ings, _, _ := renderDocs(t, []types.ProjectServiceConfig{publicSvc("web", nil, ""), publicSvc("api", nil, "api")}, Options{
		Namespace: "apps", Domain: "example.com", Provider: "azure", LegacyIngressesUnread: true,
	})
	if ings["web"].Spec.IngressClassName != "" {
		t.Fatalf("an unread cluster must not move web, got %q", ings["web"].Spec.IngressClassName)
	}
	if ings["api"].Spec.IngressClassName != PlatformTraefikIngressClass {
		t.Fatalf("an explicit hostname still moves, got %q", ings["api"].Spec.IngressClassName)
	}
}

// TestLegacyIngressNames reads only the renderer's own Ingresses in the old shape.
func TestLegacyIngressNames(t *testing.T) {
	raw := []byte(`{"items":[
	 {"metadata":{"name":"web","labels":{"app.kubernetes.io/name":"web"}},"spec":{}},
	 {"metadata":{"name":"api","labels":{"app.kubernetes.io/name":"api"}},"spec":{"ingressClassName":"alethia-traefik"}},
	 {"metadata":{"name":"mine","labels":{"team":"x"}},"spec":{}},
	 {"metadata":{"name":"shop","labels":{"app.kubernetes.io/name":"shop"},"annotations":{"alb.ingress.kubernetes.io/group.name":"alethia-0123456789ab"}},"spec":{"ingressClassName":"alb"}},
	 {"metadata":{"name":"blog","labels":{"app.kubernetes.io/name":"blog"},"annotations":{"alb.ingress.kubernetes.io/scheme":"internet-facing"}},"spec":{"ingressClassName":"alb"}}
	]}`)
	hz, err := LegacyIngressNames(raw, "hetzner")
	if err != nil {
		t.Fatal(err)
	}
	if !hz["web"] || hz["api"] || hz["mine"] {
		t.Fatalf("hetzner legacy set wrong: %v", hz)
	}
	aws, _ := LegacyIngressNames(raw, "aws")
	if !aws["blog"] || aws["shop"] || aws["mine"] {
		t.Fatalf("aws legacy set wrong: %v", aws)
	}
	gcp, _ := LegacyIngressNames(raw, "gcp")
	if len(gcp) != 0 {
		t.Fatalf("gcp did not change shape, so nothing is legacy: %v", gcp)
	}
	if _, err := LegacyIngressNames([]byte("nope"), "aws"); err == nil {
		t.Fatal("a listing that is not JSON must be refused")
	}
}

// TestIngressShapeChanged names the clouds whose Ingress #10685 changed.
func TestIngressShapeChanged(t *testing.T) {
	for p, want := range map[string]bool{providerAWS: true, providerAzure: true, providerHetzner: true, "gcp": false, "": false} {
		if IngressShapeChanged(p) != want {
			t.Errorf("IngressShapeChanged(%q) = %v, want %v", p, !want, want)
		}
	}
}
