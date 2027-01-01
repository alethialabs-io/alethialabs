// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file holds the Ingress half of the renderer: which services are public and at what host
// (planIngresses), host validation, and the per-cloud IngressClass, annotations and TLS
// (ingressExposure). Split out of generate.go by the beta seams change (#10663); the per-service
// public switch and hostname are #10685's.

package manifests

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// ingressHostRe is the RFC-1123 DNS subdomain form an Ingress rule host takes, plus the leading
// `*.` wildcard k8s permits. Same reasoning as imageRefRe: no rune here can break a YAML scalar.
var ingressHostRe = regexp.MustCompile(`^(\*\.)?[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`)

// isValidIngressHost reports whether s is a plausible, YAML-inert Ingress host.
func isValidIngressHost(s string) bool { return len(s) <= 253 && ingressHostRe.MatchString(s) }

// hostnameLabelRe is one DNS label: what a service's Hostname may be. No dots, so a hostname can
// never reach outside the environment's own domain, and no wildcard.
var hostnameLabelRe = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)

// awsALBIngressClass is the IngressClass the aws-load-balancer-controller chart creates. The chart
// does not mark it default, so an Ingress that names no class is reconciled by nothing on EKS.
const awsALBIngressClass = "alb"

// AzureAppGatewayIngressClass is the IngressClass the Application Gateway Ingress Controller
// reconciles (infra/templates/argocd/azure-application-gateway-ingress.yaml).
const AzureAppGatewayIngressClass = "azure-application-gateway"

// PlatformTraefikIngressClass is the IngressClass of the Traefik the platform installs where the
// cloud has no ingress controller of its own (infra/templates/argocd/traefik.yaml): Hetzner, and
// Azure with no Application Gateway. It is deliberately not the add-on's class name ("traefik"), so
// a customer's own Traefik and the platform's never claim each other's Ingresses by name.
const PlatformTraefikIngressClass = "alethia-traefik"

// AzureAppGatewayOutput is the tofu output naming the project's Application Gateway, null when the
// deploy provisioned none. argocd.BuildFromOutputs reads the same key into AzureAppGatewayName,
// which gates AGIC and the platform Traefik, so the renderer and the cluster agree on the class.
const AzureAppGatewayOutput = "application_gateway_name"

// IngressClusterIssuer is the cert-manager ClusterIssuer a public Ingress on Azure or Hetzner asks
// for its certificate. It equals argocd.CertManagerIssuerName (pinned by a test in that package,
// which can import this one; the reverse would be a cycle).
const IngressClusterIssuer = "letsencrypt-prod"

// albGroupNameRe is the shape the aws-load-balancer-controller accepts for an IngressGroup name.
var albGroupNameRe = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,61}[a-z0-9])?$`)

// albGroupOrderStep and albGroupOrderMax space the group.order values (10, 20, …) and keep them
// inside the controller's accepted range, which ends at 1000.
const (
	albGroupOrderStep = 10
	albGroupOrderMax  = 1000
)

// acmARNRe is the shape of an ACM certificate ARN, checked before it is written into an annotation.
var acmARNRe = regexp.MustCompile(`^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/[A-Za-z0-9-]+$`)

// EffectivelyPublic reports whether a service answers on the internet: its Public switch when the
// design set one, else the rule every snapshot from before the switch follows, public exactly when
// the environment has a domain. The console writes `public` only when it differs from that rule, so
// an existing design keeps the exposure it had.
func EffectivelyPublic(s types.ProjectServiceConfig, domain string) bool {
	if s.Public != nil {
		return *s.Public
	}
	return domain != ""
}

// longRunning reports whether a service is a workload an Ingress can front: a Deployment (the empty
// type means one). Jobs and cron jobs serve no traffic and get no Service.
func longRunning(s types.ProjectServiceConfig) bool {
	return s.Type == "" || s.Type == types.ServiceWorkloadTypeDeployment
}

// serviceIngress is the Ingress one service gets: its host and, on AWS, its place in the shared
// ALB's rule order.
type serviceIngress struct {
	host  string
	order int
}

// planIngresses decides, for the whole service list at once, which services get an Ingress and at
// what host. Keyed by the service's index in services. A service gets one when it is effectively
// public, long-running, the environment has a domain, and no other service resolves to the same
// host. The second result is the warnings for the caller's skipped list:
//
//   - a service switched public in an environment with no domain has no hostname to answer on;
//   - a hostname that is not one DNS label is not used;
//   - two public services resolving to the same host both go without, named together — picking one
//     would be picking by list order, and the console refuses the design before it gets here.
//
// Services whose names collide under dns1123 are left out entirely: FromServices renders neither.
// The order is each service's position among the services that get an Ingress, sorted by their
// object name, so it does not move when the design lists its services differently.
func planIngresses(services []types.ProjectServiceConfig, domain string) (map[int]serviceIngress, []string) {
	collided := map[string]bool{}
	for _, c := range NameCollisions(serviceNames(services)) {
		for _, n := range c.Names {
			collided[n] = true
		}
	}
	var warnings []string
	byHost := map[string][]int{}
	hostOrder := []string{}
	for i, s := range services {
		if collided[s.Name] || !longRunning(s) || !EffectivelyPublic(s, domain) {
			continue
		}
		name := dns1123(s.Name)
		if domain == "" {
			warnings = append(warnings, fmt.Sprintf("%s: the service is public, but the environment has no domain, so it has no hostname and no Ingress is rendered. Set a domain on the environment, or make the service private.", name))
			continue
		}
		label := name
		if s.Hostname != "" {
			if !hostnameLabelRe.MatchString(s.Hostname) {
				warnings = append(warnings, fmt.Sprintf("%s: hostname %q is not one DNS label (lowercase letters, digits and hyphens, at most 63), so no Ingress is rendered.", name, s.Hostname))
				continue
			}
			label = s.Hostname
		}
		host := label + "." + domain
		if _, seen := byHost[host]; !seen {
			hostOrder = append(hostOrder, host)
		}
		byHost[host] = append(byHost[host], i)
	}
	type candidate struct {
		idx  int
		name string
		host string
	}
	var winners []candidate
	for _, host := range hostOrder {
		idxs := byHost[host]
		if len(idxs) > 1 {
			names := make([]string, 0, len(idxs))
			for _, i := range idxs {
				names = append(names, services[i].Name)
			}
			warnings = append(warnings, fmt.Sprintf("%s: services %s all answer at %s, so none of them gets an Ingress. Give each public service its own hostname.", dns1123(services[idxs[0]].Name), strings.Join(quoteAll(names), ", "), host))
			continue
		}
		winners = append(winners, candidate{idx: idxs[0], name: dns1123(services[idxs[0]].Name), host: host})
	}
	sort.SliceStable(winners, func(a, b int) bool { return winners[a].name < winners[b].name })
	out := make(map[int]serviceIngress, len(winners))
	for k, w := range winners {
		order := albGroupOrderStep * (k + 1)
		if order > albGroupOrderMax {
			order = albGroupOrderMax
		}
		out[w.idx] = serviceIngress{host: w.host, order: order}
	}
	return out, warnings
}

// PublicIngressCount is how many services get an Ingress under this domain — the same decision
// FromServices makes. argocd reads it to decide whether the platform's certificate issuer is needed.
func PublicIngressCount(services []types.ProjectServiceConfig, domain string) int {
	plan, _ := planIngresses(services, domain)
	return len(plan)
}

// ingressExposure returns the IngressClass, annotations and TLS Secret name that bind one public
// service's Ingress to the cloud's ingress controller. An empty TLS Secret means no `spec.tls`.
//
// AWS: a public ALB (maintainer decision, 2026-11-15). Without a class the Ingress was never
// reconciled and never got an address, so ArgoCD reported the app Progressing forever (e2e run
// 43747878988). target-type ip routes straight to pod IPs, so the ClusterIP Service suffices. When
// the deploy issued an ACM certificate (the acm_certificate_arn output), the ALB serves HTTPS with
// it and redirects HTTP; with none it serves HTTP only, because the controller's certificate
// auto-discovery fails the whole Ingress when no certificate matches the host. With an IngressGroup
// every public service of the environment shares ONE ALB, each Ingress a set of rules on it in
// group.order; without one (a snapshot with no environment id) each Ingress gets its own ALB, as
// before.
//
// Azure with an Application Gateway: AGIC's class. Azure without one, and Hetzner: the platform
// Traefik, serving HTTPS only on its websecure entry point (its web entry point redirects). Both ask
// cert-manager for the certificate through the ClusterIssuer and name the Secret it writes.
//
// GCP and Alibaba return nothing: their rendering is unchanged.
func ingressExposure(opts Options, name string, order int) (string, map[string]string, string) {
	switch opts.Provider {
	case providerAWS:
		ann := map[string]string{
			"alb.ingress.kubernetes.io/scheme":       "internet-facing",
			"alb.ingress.kubernetes.io/target-type":  "ip",
			"alb.ingress.kubernetes.io/listen-ports": `[{"HTTP":80}]`,
		}
		if arn := opts.Outputs["acm_certificate_arn"]; acmARNRe.MatchString(arn) {
			ann["alb.ingress.kubernetes.io/certificate-arn"] = arn
			ann["alb.ingress.kubernetes.io/listen-ports"] = `[{"HTTP":80},{"HTTPS":443}]`
			ann["alb.ingress.kubernetes.io/ssl-redirect"] = "443"
		}
		if albGroupNameRe.MatchString(opts.IngressGroup) {
			ann["alb.ingress.kubernetes.io/group.name"] = opts.IngressGroup
			ann["alb.ingress.kubernetes.io/group.order"] = strconv.Itoa(order)
		}
		return awsALBIngressClass, ann, ""
	case providerAzure:
		if opts.Outputs[AzureAppGatewayOutput] != "" {
			return AzureAppGatewayIngressClass, map[string]string{"cert-manager.io/cluster-issuer": IngressClusterIssuer}, name + "-tls"
		}
		return PlatformTraefikIngressClass, traefikIngressAnnotations(), name + "-tls"
	case providerHetzner:
		return PlatformTraefikIngressClass, traefikIngressAnnotations(), name + "-tls"
	}
	return "", nil, ""
}

// traefikIngressAnnotations are the annotations of a public Ingress served by the platform Traefik:
// the certificate from the ClusterIssuer, and a router on the HTTPS entry point only.
func traefikIngressAnnotations() map[string]string {
	return map[string]string{
		"cert-manager.io/cluster-issuer":                   IngressClusterIssuer,
		"traefik.ingress.kubernetes.io/router.entrypoints": "websecure",
		"traefik.ingress.kubernetes.io/router.tls":         "true",
	}
}

// keepsLegacyIngress reports whether a service keeps the Ingress shape the renderer gave it before
// #10685: the design has not switched it explicitly (no `public`, no `hostname` in the snapshot) and
// the cluster already serves it in that shape, or the cluster could not be read.
//
// WHY. Before #10685 an AWS service had its own ALB, and an Azure or Hetzner service had a class-less
// Ingress that whatever controller the customer installed may be serving. The new shape moves the
// hostname to the environment's shared ALB, or to the platform Traefik, which is a new load balancer
// with a new address: until external-dns rewrites the record and its TTL runs out, and on Azure and
// Hetzner until cert-manager has issued the certificate, the hostname would answer from the wrong
// place or not at all. Nothing orders those steps safely for a live hostname, so an existing one
// stays where it is. A service the person switches explicitly (setting a hostname, or making it
// public in an environment that had no domain) takes the new shape, and so does every Ingress the
// cluster does not have yet.
func keepsLegacyIngress(opts Options, s types.ProjectServiceConfig, name string) bool {
	if s.Public != nil || s.Hostname != "" {
		return false
	}
	return opts.LegacyIngressesUnread || opts.LegacyIngresses[name]
}

// legacyIngressExposure is ingressExposure as it was before #10685: on AWS an ALB of the Ingress's own
// (no group), serving the ACM certificate when there is one; on every other cloud no class and no
// annotations.
func legacyIngressExposure(opts Options) (string, map[string]string) {
	if opts.Provider != providerAWS {
		return "", nil
	}
	ann := map[string]string{
		"alb.ingress.kubernetes.io/scheme":       "internet-facing",
		"alb.ingress.kubernetes.io/target-type":  "ip",
		"alb.ingress.kubernetes.io/listen-ports": `[{"HTTP":80}]`,
	}
	if arn := opts.Outputs["acm_certificate_arn"]; acmARNRe.MatchString(arn) {
		ann["alb.ingress.kubernetes.io/certificate-arn"] = arn
		ann["alb.ingress.kubernetes.io/listen-ports"] = `[{"HTTP":80},{"HTTPS":443}]`
		ann["alb.ingress.kubernetes.io/ssl-redirect"] = "443"
	}
	return awsALBIngressClass, ann
}

// legacyIngressList is the slice of `kubectl get ingress -o json` LegacyIngressNames reads.
type legacyIngressList struct {
	Items []struct {
		Metadata struct {
			Name        string            `json:"name"`
			Labels      map[string]string `json:"labels"`
			Annotations map[string]string `json:"annotations"`
		} `json:"metadata"`
		Spec struct {
			IngressClassName string `json:"ingressClassName"`
		} `json:"spec"`
	} `json:"items"`
}

// LegacyIngressNames reads the app namespace's Ingresses (`kubectl get ingress -o json`) and returns
// the names of the ones this renderer wrote before #10685 (labelled app.kubernetes.io/name with
// their own name): on AWS, an ALB Ingress in no IngressGroup; on Azure and Hetzner, an Ingress with
// no class. Other clouds render as before, so none is returned for them.
func LegacyIngressNames(raw []byte, provider string) (map[string]bool, error) {
	var list legacyIngressList
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, fmt.Errorf("the ingress listing is not kubectl JSON: %w", err)
	}
	out := map[string]bool{}
	for _, it := range list.Items {
		name := it.Metadata.Name
		if it.Metadata.Labels["app.kubernetes.io/name"] != name {
			continue
		}
		switch provider {
		case providerAWS:
			if it.Metadata.Annotations["alb.ingress.kubernetes.io/group.name"] == "" {
				out[name] = true
			}
		case providerAzure, providerHetzner:
			if it.Spec.IngressClassName == "" {
				out[name] = true
			}
		}
	}
	return out, nil
}

// IngressShapeChanged reports whether #10685 changed the Ingress this cloud renders, so the deploy
// must read the cluster's live Ingresses before rendering (LegacyIngressNames): AWS (the shared ALB
// group), Azure and Hetzner (an ingress class and TLS). GCP and Alibaba render as before.
func IngressShapeChanged(provider string) bool {
	switch provider {
	case providerAWS, providerAzure, providerHetzner:
		return true
	}
	return false
}
