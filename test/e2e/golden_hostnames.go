// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The golden run's EXPOSURE check (#10685) — the PURE half, untagged like golden.go.
//
// G8 reaches https://web.<domain> over a valid chain. That alone would also pass if EVERY service
// of the golden design had been given a hostname and a load balancer, which is what the renderer
// did before services were private by default. So G8 also reads the app namespace and passes only
// when exactly one thing is exposed:
//
//	web        has exactly one Ingress, whose only host is web.<domain>, with the cloud's class: the
//	           shared ALB group on AWS (group.name set), the Application Gateway or the platform
//	           Traefik on Azure, the platform Traefik on Hetzner. On Azure and Hetzner the Ingress
//	           carries spec.tls for that host (cert-manager issues it); on AWS the ALB serves ACM.
//	the rest   no other Ingress in the namespace, and every Service is ClusterIP — no LoadBalancer
//	           or NodePort Service reaches past the cluster.
//
// The G8 driver runs `kubectl get ingress,service -n <app namespace> -o json` with the run's
// kubeconfig, hands the output to parseGoldenExposure, and folds judgeGoldenExposure into G8 with
// combineGoldenG8. No cloud is touched by this file.
package e2e

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// goldenExposureIngress is one Ingress as the exposure check reads it.
type goldenExposureIngress struct {
	Name        string
	Class       string
	Hosts       []string
	TLSHosts    []string
	Annotations map[string]string
}

// goldenExposure is the app namespace's Ingresses and the type of each Service.
type goldenExposure struct {
	Ingresses    []goldenExposureIngress
	ServiceTypes map[string]string
}

// goldenKubeList is the slice of `kubectl get ingress,service -o json` the check reads.
type goldenKubeList struct {
	Items []struct {
		Kind     string `json:"kind"`
		Metadata struct {
			Name        string            `json:"name"`
			Annotations map[string]string `json:"annotations"`
		} `json:"metadata"`
		Spec struct {
			Type             string  `json:"type"`
			IngressClassName *string `json:"ingressClassName"`
			Rules            []struct {
				Host string `json:"host"`
			} `json:"rules"`
			TLS []struct {
				Hosts []string `json:"hosts"`
			} `json:"tls"`
		} `json:"spec"`
	} `json:"items"`
}

// parseGoldenExposure reads `kubectl get ingress,service -o json` into a goldenExposure.
func parseGoldenExposure(raw []byte) (goldenExposure, error) {
	var list goldenKubeList
	if err := json.Unmarshal(raw, &list); err != nil {
		return goldenExposure{}, fmt.Errorf("the ingress and service listing is not kubectl JSON: %w", err)
	}
	out := goldenExposure{ServiceTypes: map[string]string{}}
	for _, it := range list.Items {
		switch it.Kind {
		case "Service":
			t := it.Spec.Type
			if t == "" {
				t = "ClusterIP"
			}
			out.ServiceTypes[it.Metadata.Name] = t
		case "Ingress":
			ing := goldenExposureIngress{Name: it.Metadata.Name, Annotations: it.Metadata.Annotations}
			if it.Spec.IngressClassName != nil {
				ing.Class = *it.Spec.IngressClassName
			}
			for _, r := range it.Spec.Rules {
				ing.Hosts = append(ing.Hosts, r.Host)
			}
			for _, t := range it.Spec.TLS {
				ing.TLSHosts = append(ing.TLSHosts, t.Hosts...)
			}
			out.Ingresses = append(out.Ingresses, ing)
		}
	}
	return out, nil
}

// goldenExposureClasses is the IngressClass a public service's Ingress must name, per cloud. Azure
// takes either: the Application Gateway when the project has one, the platform Traefik otherwise.
var goldenExposureClasses = map[string][]string{
	"aws":     {"alb"},
	"azure":   {"azure-application-gateway", "alethia-traefik"},
	"hetzner": {"alethia-traefik"},
}

// judgeGoldenExposure passes when `public` is the only exposed service of the namespace: one Ingress,
// host <public>.<domain>, the cloud's class (and the ALB group on AWS, TLS on Azure and Hetzner), and
// every Service ClusterIP.
func judgeGoldenExposure(obs goldenExposure, cloud, public, domain string) goldenStepResult {
	want := public + "." + domain
	ev := map[string]string{"exposed_host": want, "ingresses": fmt.Sprint(len(obs.Ingresses))}
	var bad []string
	var found *goldenExposureIngress
	for i := range obs.Ingresses {
		ing := obs.Ingresses[i]
		if len(ing.Hosts) == 1 && ing.Hosts[0] == want {
			if found != nil {
				bad = append(bad, fmt.Sprintf("two Ingresses answer %s (%s, %s)", want, found.Name, ing.Name))
				continue
			}
			found = &obs.Ingresses[i]
			continue
		}
		bad = append(bad, fmt.Sprintf("Ingress %s exposes %s, which the design keeps private", ing.Name, strings.Join(ing.Hosts, ", ")))
	}
	if found == nil {
		bad = append(bad, "no Ingress answers "+want)
	} else {
		ev["class"] = found.Class
		classes, known := goldenExposureClasses[cloud]
		if !known {
			bad = append(bad, "public hostnames are not built on "+cloud)
		} else if !goldenContains(classes, found.Class) {
			bad = append(bad, fmt.Sprintf("the Ingress for %s names class %q, want one of %s", want, found.Class, strings.Join(classes, ", ")))
		}
		if cloud == "aws" && found.Annotations["alb.ingress.kubernetes.io/group.name"] == "" {
			bad = append(bad, "the Ingress for "+want+" is not in the environment's shared ALB group")
		}
		if (cloud == "azure" || cloud == "hetzner") && !goldenContains(found.TLSHosts, want) {
			bad = append(bad, "the Ingress for "+want+" carries no TLS for its host")
		}
	}
	names := make([]string, 0, len(obs.ServiceTypes))
	for name := range obs.ServiceTypes {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if t := obs.ServiceTypes[name]; t != "ClusterIP" {
			bad = append(bad, fmt.Sprintf("Service %s is %s, not ClusterIP", name, t))
		}
	}
	if len(bad) > 0 {
		return goldenJudge("G8", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G8", true, fmt.Sprintf("only %s is exposed; %d other service(s) stay ClusterIP", want, len(names)-1), ev)
}

// goldenContains reports whether list holds s.
func goldenContains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
