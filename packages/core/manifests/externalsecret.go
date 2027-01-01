// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file renders the ExternalSecret half of a W3 service→backing-infra binding: the keyless
// last hop that materializes a provisioned credential into an in-cluster k8s Secret the workload
// references (management W3, service→backing-infra binding). A binding's NON-secret facets
// (endpoint/port) are templated from tofu outputs by the render-bindings lane; its CREDENTIAL
// facets (username/password/…) resolve here — an ExternalSecret pulls the value from the resource's
// provisioned secret through the per-cloud ESO ClusterSecretStore (IRSA/WIF, no platform-held
// credential) into a k8s Secret whose keys are the FACET names (cloud-independent), which the
// workload's env then reads via secretKeyRef.
//
// Generation is pure + deterministic (golden-testable), like the rest of this package. The caller
// (the provisioner, which holds the tofu outputs) resolves each binding's remote secret name and
// the cloud provider; this file does not read outputs.
package manifests

import (
	"bytes"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"text/template"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// credentialFacet is the set of binding `From` facets that resolve to a SECRET value (materialized
// via ExternalSecret) rather than a templated tofu output. connection_string is not a key of any
// cloud's secret: it is composed by an ESO template from username + password and the resolved host
// (ConnectionStringTemplate, ExternalSecretParams.ConnectionTemplate).
var credentialFacet = map[string]bool{
	"username":          true,
	"password":          true,
	"connection_string": true,
	// value — the single opaque value of a `secret`-kind binding (a project secret resolved from a
	// pluggable SaaS store). Credential (materialized via ExternalSecret/secretKeyRef), not a
	// templated output. Its store + remote key come from the project secret, not a cloud master
	// secret, so it renders via RenderSecretBindingExternalSecret rather than the cloud facetProperty path.
	"value": true,
}

// IsCredentialFacet reports whether a binding injection's `From` is a credential (secret) facet —
// i.e. resolved via an ExternalSecret/secretKeyRef, not a templated tofu output. Shared with the
// render-bindings lane so both partition a binding's injections the same way.
func IsCredentialFacet(from string) bool { return credentialFacet[from] }

// CredentialFacetNames returns a binding's distinct credential facets (`From` values), sorted, for
// deterministic rendering. Empty → the binding needs no ExternalSecret (endpoint/port only).
func CredentialFacetNames(b types.ServiceBinding) []string {
	seen := map[string]bool{}
	var out []string
	for _, inj := range b.Inject {
		facet := string(inj.From)
		if credentialFacet[facet] && !seen[facet] {
			seen[facet] = true
			out = append(out, facet)
		}
	}
	sort.Strings(out)
	return out
}

// BindingSecretName is the k8s Secret a binding's credential facets materialize into — the ONE
// shared contract: the render-bindings lane's env secretKeyRef.name (generate.go) and this lane's
// ExternalSecret target both call it, so the workload reads exactly the Secret this creates. Named
// per (service, resource) so each service's Secret is self-contained in its own namespace. This is
// the single declaration for the package (generate_test.go relies on it; tested in
// externalsecret_test.go).
func BindingSecretName(serviceName string, t types.ServiceBindingTarget) string {
	return dns1123(serviceName + "-" + string(t.Kind) + "-" + t.Name)
}

// StoreNameFor maps a cloud provider to its ESO ClusterSecretStore name (defined per-cloud in
// infra/templates/argocd/external-secrets-operator.yaml). "" → no store for that provider (e.g.
// Hetzner): a credential facet there cannot be satisfied and is reported, not silently dropped.
func StoreNameFor(provider string) string {
	switch provider {
	case "aws":
		return "secretstore-aws"
	case "gcp":
		return "secretstore-gcp"
	case "azure":
		return "secretstore-azure"
	case "alibaba":
		return "secretstore-alibaba"
	}
	return ""
}

// facetProperty maps a credential facet to the property key inside the cloud's provisioned
// master-credentials secret. ok=false → that cloud's secret has no such key. The k8s Secret key we
// write is always the FACET name (so secretKeyRef.key is cloud-independent); only the remote
// property differs. Every credential secret a binding reads — the RDS-managed secret, the ElastiCache
// password user's secret, the Key Vault secrets outputs_credentials.tf writes on Azure, and Cloud
// SQL's secret — is JSON carrying `username` and `password`. connection_string is composed, not read
// (see RenderExternalSecret), so it has no property here.
func facetProperty(provider, facet string) (string, bool) {
	switch facet {
	case "username":
		return "username", true
	case "password":
		return "password", true
	}
	return "", false
}

// ExternalSecretParams is the resolved input the renderer needs for one binding. The caller (the
// provisioner) supplies Provider + RemoteKey (the tofu-provisioned secret name/ARN) from the
// deploy outputs; Facets are the binding's credential facets (see CredentialFacetNames).
type ExternalSecretParams struct {
	ServiceName string
	Namespace   string
	Target      types.ServiceBindingTarget
	Provider    string
	RemoteKey   string
	Facets      []string
	// ConnectionTemplate, when set, is the ESO template (ConnectionStringTemplate) that composes the
	// `connection_string` key from the secret's username and password. "" → that facet is reported
	// unsatisfiable. Empty for every binding that does not inject a connection string, whose output
	// is then byte-identical to before #10683.
	ConnectionTemplate string
	// Labels are extra metadata labels to stamp on the ExternalSecret (beyond the always-present
	// name + managed-by:alethia). Empty by default — the caller (e.g. the BYO-chart binding lane)
	// sets a marker label so it can prune its own runner-applied ExternalSecrets later. Each value
	// renders as a quoted string (see quotedLabels), whatever it looks like.
	Labels map[string]string
}

type esDatum struct{ SecretKey, RemoteKey, Property string }

type esLabel struct{ Key, Value string }

// esTemplateKey is one key of the materialized Secret when the ExternalSecret carries a template:
// with a template, ESO writes ONLY the templated keys, so every requested facet is listed, each value
// already a double-quoted YAML scalar.
type esTemplateKey struct{ Key, Value string }

// quotedLabels turns a caller's extra labels into template rows, sorted by key, with every VALUE
// rendered as a double-quoted YAML scalar. The template writes a row's value verbatim, so an
// unquoted `true`, `false`, `null` or a bare number would reach the API server as a boolean, null or
// integer — and a label value must be a string, so the whole object is rejected at apply. Quoting
// here, at the one place caller-supplied labels enter the template, makes the rendered type a
// property of the renderer rather than of whichever value a caller happened to pick.
func quotedLabels(labels map[string]string) []esLabel {
	out := make([]esLabel, 0, len(labels))
	for k, v := range labels {
		out = append(out, esLabel{Key: k, Value: strconv.Quote(v)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

type esTemplateData struct {
	Name        string
	Namespace   string
	StoreName   string
	Data        []esDatum
	ExtraLabels []esLabel
	// Annotations, when set, render onto the ExternalSecret's metadata. Binding-credential secrets
	// (#618) pass none (output byte-identical); the keyless bootstrap Job's ADMIN secret (#722 R5)
	// passes ArgoCD hook annotations so it (and, via ownerRef, the materialized admin Secret) is
	// created just-in-time and deleted after the PreSync phase — no lingering superuser credential.
	Annotations map[string]string
	// TemplateData, when set, renders a target.template (engine v2) — the connection_string lane.
	TemplateData []esTemplateKey
}

// v1beta1 to match the deployed ESO chart (0.9.20) + the ClusterSecretStore definitions in
// infra/templates/argocd/external-secrets-operator.yaml (the v1 API only exists in ESO ≥ 0.10, so the
// whole 0.9.x line — including the 0.9.20 pin that unlocked the infisical provider — stays v1beta1).
var externalSecretTmpl = template.Must(template.New("externalsecret").Parse(`apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
    app.kubernetes.io/managed-by: alethia
{{- range .ExtraLabels }}
    {{ .Key }}: {{ .Value }}
{{- end }}
  {{- if .Annotations }}
  annotations:
    {{- range $k, $v := .Annotations }}
    {{ $k }}: {{ printf "%q" $v }}
    {{- end }}
  {{- end }}
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: {{ .StoreName }}
    kind: ClusterSecretStore
  target:
    name: {{ .Name }}
    creationPolicy: Owner
{{- if .TemplateData }}
    template:
      engineVersion: v2
      data:
{{- range .TemplateData }}
        {{ .Key }}: {{ .Value }}
{{- end }}
{{- end }}
  data:
{{- range .Data }}
    - secretKey: {{ .SecretKey }}
      remoteRef:
        key: {{ .RemoteKey }}
{{- if .Property }}
        property: {{ .Property }}
{{- end }}
{{- end }}
`))

// RenderExternalSecret renders the ExternalSecret that materializes a binding's credential facets
// into a k8s Secret (named BindingSecretName) via the provider's ClusterSecretStore. It returns
// (yaml, skipped, err): yaml is "" when nothing is materializable, and `skipped` names the reason
// (no store for the provider, no provisioned secret name, or a facet the cloud secret lacks) so the
// caller reports rather than silently drops — mirroring FromServices' skipped-services report.
func RenderExternalSecret(p ExternalSecretParams) (string, []string, error) {
	secretName := BindingSecretName(p.ServiceName, p.Target)

	store := StoreNameFor(p.Provider)
	if store == "" {
		return "", []string{fmt.Sprintf("%s: no ClusterSecretStore for provider %q — credential facets unsatisfiable", secretName, p.Provider)}, nil
	}
	if strings.TrimSpace(p.RemoteKey) == "" {
		return "", []string{fmt.Sprintf("%s: no provisioned secret for %s/%s — credential facets unsatisfiable", secretName, p.Target.Kind, p.Target.Name)}, nil
	}

	var data []esDatum
	var skipped []string
	var keep []string // the facets the Secret will carry, in order
	wantConn := false
	for _, f := range p.Facets {
		if !credentialFacet[f] {
			continue // ignore non-secret facets defensively (they are the render-bindings lane's job)
		}
		if f == "connection_string" {
			if strings.TrimSpace(p.ConnectionTemplate) == "" {
				skipped = append(skipped, fmt.Sprintf("%s: facet %q cannot be composed on %s from the outputs", secretName, f, p.Provider))
				continue
			}
			wantConn = true
			keep = append(keep, f)
			continue
		}
		prop, ok := facetProperty(p.Provider, f)
		if !ok {
			skipped = append(skipped, fmt.Sprintf("%s: facet %q is not in the %s master secret", secretName, f, p.Provider))
			continue
		}
		data = append(data, esDatum{SecretKey: f, RemoteKey: p.RemoteKey, Property: prop})
		keep = append(keep, f)
	}
	if len(keep) == 0 {
		return "", skipped, nil
	}
	var tmplData []esTemplateKey
	if wantConn {
		// The template reads username and password from the remote secret even when the workload
		// injects neither, so both are fetched; only the requested facets are written to the Secret.
		have := map[string]bool{}
		for _, d := range data {
			have[d.SecretKey] = true
		}
		for _, f := range []string{"password", "username"} {
			if !have[f] {
				prop, _ := facetProperty(p.Provider, f)
				data = append(data, esDatum{SecretKey: f, RemoteKey: p.RemoteKey, Property: prop})
			}
		}
		sort.Slice(data, func(i, j int) bool { return data[i].SecretKey < data[j].SecretKey })
		for _, f := range keep {
			v := "{{ ." + f + " }}"
			if f == "connection_string" {
				v = p.ConnectionTemplate
			}
			tmplData = append(tmplData, esTemplateKey{Key: f, Value: strconv.Quote(v)})
		}
	}

	ns := p.Namespace
	if ns == "" {
		ns = "default"
	}
	extraLabels := quotedLabels(p.Labels)

	var buf bytes.Buffer
	if err := externalSecretTmpl.Execute(&buf, esTemplateData{
		Name:         secretName,
		Namespace:    ns,
		StoreName:    store,
		Data:         data,
		ExtraLabels:  extraLabels,
		TemplateData: tmplData,
	}); err != nil {
		return "", skipped, fmt.Errorf("render external secret %s: %w", secretName, err)
	}
	return strings.TrimSpace(buf.String()) + "\n", skipped, nil
}

// SecretBindingExternalSecretParams is the resolved input for materializing a project SECRET (a
// value held in a pluggable SaaS store — Vault/OpenBao/Doppler/generic) into a workload's k8s Secret
// via ESO. Distinct from the cloud master-credential binding path (ExternalSecretParams): the store
// is the SaaS ClusterSecretStore (secretstore-<slug>, rendered by the runtime-read lane), the remote
// key is the project secret's OWN name (its KV path / Doppler key), and the value lives under a
// single property (Vault KV: "value"; Doppler: flat — no property). The materialized k8s Secret is
// named BindingSecretName (the same contract resolveBindings' secretKeyRef.name reads) with a single
// key "value".
type SecretBindingExternalSecretParams struct {
	ServiceName string
	Namespace   string
	Target      types.ServiceBindingTarget // Kind "secret", Name = the project secret's name
	StoreName   string                     // secretstore-<slug> (from the secret's connector provider)
	RemoteKey   string                     // the project secret's name (KV path / Doppler key)
	Property    string                     // "value" for a Vault-kind store; "" for Doppler (flat)
	Labels      map[string]string
}

// secretBindingValueKey is the single k8s Secret data key a materialized project secret lands under
// — it MUST equal the `value` facet name so resolveBindings' secretKeyRef.key (string(inj.From)) and
// this ExternalSecret's target key stay in lock-step.
const secretBindingValueKey = "value"

// RenderSecretBindingExternalSecret renders the ExternalSecret that materializes a project secret's
// value into a k8s Secret via the SaaS ClusterSecretStore. The caller (writeBindingExternalSecrets)
// resolves StoreName/RemoteKey/Property from the project secret's connector; a missing store is a
// caller-side fail-closed skip, so this assumes StoreName != "".
func RenderSecretBindingExternalSecret(p SecretBindingExternalSecretParams) (string, error) {
	secretName := BindingSecretName(p.ServiceName, p.Target)
	ns := p.Namespace
	if ns == "" {
		ns = "default"
	}
	extraLabels := quotedLabels(p.Labels)

	var buf bytes.Buffer
	if err := externalSecretTmpl.Execute(&buf, esTemplateData{
		Name:        secretName,
		Namespace:   ns,
		StoreName:   p.StoreName,
		Data:        []esDatum{{SecretKey: secretBindingValueKey, RemoteKey: p.RemoteKey, Property: p.Property}},
		ExtraLabels: extraLabels,
	}); err != nil {
		return "", fmt.Errorf("render secret-binding external secret %s: %w", secretName, err)
	}
	return strings.TrimSpace(buf.String()) + "\n", nil
}
