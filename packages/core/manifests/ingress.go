// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file holds the Ingress half of the renderer: host validation and the per-cloud IngressClass
// and annotations. Split out of generate.go by the beta seams change (#10663) so the hostnames lane
// owns it alone; nothing here changed in the move.

package manifests

import (
	"regexp"
)

// ingressHostRe is the RFC-1123 DNS subdomain form an Ingress rule host takes, plus the leading
// `*.` wildcard k8s permits. Same reasoning as imageRefRe: no rune here can break a YAML scalar.
var ingressHostRe = regexp.MustCompile(`^(\*\.)?[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`)

// isValidIngressHost reports whether s is a plausible, YAML-inert Ingress host.
func isValidIngressHost(s string) bool { return len(s) <= 253 && ingressHostRe.MatchString(s) }

// awsALBIngressClass is the IngressClass the aws-load-balancer-controller chart creates. The chart
// does not mark it default, so an Ingress that names no class is reconciled by nothing on EKS.
const awsALBIngressClass = "alb"

// acmARNRe is the shape of an ACM certificate ARN, checked before it is written into an annotation.
var acmARNRe = regexp.MustCompile(`^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/[A-Za-z0-9-]+$`)

// ingressExposure returns the IngressClass and annotations that bind a generated app's Ingress to
// the cloud's ingress controller.
//
// AWS: a public ALB (maintainer decision, 2026-11-15). Without a class the Ingress was never
// reconciled and never got an address, so ArgoCD reported the app Progressing forever (e2e run
// 43747878988). target-type ip routes straight to pod IPs, so the ClusterIP Service suffices. When
// the deploy issued an ACM certificate (the acm_certificate_arn output), the ALB serves HTTPS with
// it and redirects HTTP; with none it serves HTTP only, because the controller's certificate
// auto-discovery fails the whole Ingress when no certificate matches the host.
//
// Other clouds return nothing: their rendering is unchanged.
func ingressExposure(opts Options) (string, map[string]string) {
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
