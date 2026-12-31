// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file holds the workload half of the renderer: the App model, the Deployment/Service/Ingress
// template, image validation, RenderApp and FromServices. Split out of generate.go by the beta seams
// change (#10663) so the workloads lane owns it alone; nothing here changed in the move.

package manifests

import (
	"bytes"
	"fmt"
	"regexp"
	"strings"
	"text/template"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// App is one deployable service to render manifests for.
type App struct {
	// DNS-1123 name (also the Deployment/Service name + selector label value).
	Name string
	// Target namespace (defaults to "default" when empty).
	Namespace string
	// Fully-qualified container image — a digest URI (registry/repo@sha256:…) or a
	// pinned tag. REQUIRED: rendering fails on an empty image rather than fabricating
	// a mutable ":latest" (which verify/k8s.go IMAGE-001 rejects).
	Image string
	// Container/Service port. 0 → 8080.
	Port int
	// Replica count. 0 → 2.
	Replicas int
	// Optional external host; when set an Ingress is emitted.
	Host string
	// IngressClassName / IngressAnnotations are the cloud's ingress controller binding for that
	// Ingress (see ingressExposure). Empty → not rendered, and the cluster's default IngressClass
	// (if any) decides.
	IngressClassName   string
	IngressAnnotations map[string]string
	// Optional ServiceAccount name (e.g. a workload-identity KSA).
	ServiceAccount string
	// When set (keyless-DB path, #722), a ServiceAccount object named ServiceAccount is EMITTED with
	// these annotations/labels — the Workload-Identity binding the pod federates through (GCP
	// iam.gke.io/gcp-service-account, Azure azure.workload.identity/*). Empty → no SA object is
	// emitted (ServiceAccount, if set, is assumed to already exist — e.g. a chart-created KSA).
	ServiceAccountAnnotations map[string]string
	ServiceAccountLabels      map[string]string
	// PodLabels are extra labels stamped on the POD TEMPLATE (never on the selector, which must stay
	// stable). Some identity webhooks key on the pod rather than its ServiceAccount — the
	// azure-workload-identity webhook injects AZURE_FEDERATED_TOKEN_FILE only into pods carrying
	// `azure.workload.identity/use`, so a keyless Azure pod whose label sat only on the SA could never
	// mint a token. Empty → not rendered (output byte-identical to a plain app).
	PodLabels map[string]string
	// Plain environment variables (values rendered quoted). Includes W3 binding-derived
	// non-secret facets (a backing resource's endpoint/port, resolved from tofu outputs).
	Env []types.ServiceEnvVar
	// SecretEnv are env vars sourced from a k8s Secret via valueFrom.secretKeyRef — W3
	// binding credential facets, materialized keylessly by an ExternalSecret (#618).
	SecretEnv []AppSecretEnv
	// Sidecars are auxiliary containers co-scheduled in the app's pod. Used by the W3 keyless-DB
	// binding path (#722): a per-cloud auth proxy the workload connects to over 127.0.0.1, so it
	// holds no database password. Empty → not rendered (output byte-identical to a plain app).
	Sidecars []Sidecar
	// Volumes are pod volumes (emptyDir only today) shared between the app's containers — e.g. the
	// Azure Entra-token file the refresher writes and the proxy reads. Empty → not rendered.
	Volumes []Volume
	// ImagePullSecrets are the names of dockerconfigjson Secrets the kubelet uses to pull the app's
	// image from a private, non-native registry (the pluggable registry connectors — dockerhub, ghcr,
	// …). Without this the pull secret those connectors create is orphaned: nothing references it, so
	// a private pull 401s. Empty → not rendered (a public image or the cluster's own-account
	// ECR/GAR/ACR, which authenticates at the node level). Attached to the pod, not the SA, so it is
	// scoped to this app and needs no namespace-default-SA patch.
	ImagePullSecrets []string
	// Compute requests/limits; nil → the opinionated scaffold defaults.
	Resources *types.ServiceResources
	// Readiness/liveness probe; nil → none.
	Probe *types.ServiceProbe
}

// AppSecretEnv is one container env var sourced from a k8s Secret key (valueFrom.secretKeyRef).
// The Secret is materialized by the ExternalSecret lane (#618) under the name BindingSecretName
// derives — this struct is the render-time half of that contract.
type AppSecretEnv struct {
	Env        string // container env var name
	SecretName string // k8s Secret name (see BindingSecretName)
	SecretKey  string // key within the Secret (the binding facet: username|password|connection_string)
}

// Sidecar is an auxiliary container co-scheduled in the app's pod. Used by the W3 keyless-DB binding
// path (#722): a per-cloud auth proxy the workload reaches over 127.0.0.1 so it holds no database
// password. Rendered after the main container, with the same hardened securityContext.
type Sidecar struct {
	Name   string
	Image  string
	Args   []string
	Env    []types.ServiceEnvVar
	Ports  []int // containerPorts to expose (e.g. the local proxy listener)
	Mounts []VolumeMount
	// Compute requests/limits; nil → defaultSidecarResources. An auth proxy is infrastructure the
	// workload does not know it has, so this is a package default rather than a canvas field — but
	// it stays overridable for a caller that knows better.
	Resources *types.ServiceResources
	// RunAsUser is the numeric UID (and GID) the container runs as; 0 → not rendered. Required for
	// an image whose USER is a NAME, such as the runner image's `runner`: with runAsNonRoot and no
	// numeric UID, the kubelet cannot verify the user is non-root and refuses to start the container
	// (CreateContainerConfigError). That is how the keyless db-authproxy never started on run
	// 43734395743.
	RunAsUser int64
}

// RunnerImageUID is the UID of the `runner` user in the runner image (apps/runner/Dockerfile.base,
// `adduser -D -u 1000 runner`). Every container that runs the runner image under runAsNonRoot must
// render it, because the image names its user rather than numbering it. Pinned to the Dockerfile by
// TestRunnerImageUIDMatchesDockerfile.
const RunnerImageUID int64 = 1000

// defaultSidecarResources is the compute envelope every auxiliary container gets unless its caller
// overrides it. Sidecars here are auth proxies and token refreshers: near-idle at steady state, with
// work proportional to CONNECTION SETUP rather than request volume, so the requests are small.
//
// RESOURCES-001 requires BOTH a cpu and a memory limit, and the cpu limit is deliberately loose. The
// keyless proxy sits on the hot path of every database connection, and a tight cpu limit does not
// shed load — it becomes CFS throttling, which surfaces as connection latency under exactly the
// burst a pod is least able to explain. Generous-but-present satisfies the control without inventing
// a throughput ceiling nothing has measured. #1511's real-apply is the first thing that could.
func defaultSidecarResources() *types.ServiceResources {
	return &types.ServiceResources{
		Requests: types.ServiceResourceQuantities{CPU: "10m", Memory: "32Mi"},
		Limits:   types.ServiceResourceQuantities{CPU: "200m", Memory: "128Mi"},
	}
}

// VolumeMount mounts a pod Volume into a container at MountPath.
type VolumeMount struct {
	Name      string
	MountPath string
	ReadOnly  bool
}

// Volume is a pod volume. Only emptyDir is supported today — the shared scratch the keyless-DB token
// refresher + proxy sidecars use; it needs no backing store and works with the app container's
// readOnlyRootFilesystem.
type Volume struct {
	Name string
}

// normalize fills defaults + sanitizes the name to DNS-1123. The image deliberately has
// NO default — see App.Image.
func (a App) normalize() App {
	a.Name = dns1123(a.Name)
	if a.Name == "" {
		a.Name = "app"
	}
	if a.Namespace == "" {
		a.Namespace = "default"
	}
	if a.Port == 0 {
		a.Port = 8080
	}
	if a.Replicas == 0 {
		a.Replicas = 2
	}
	if a.Resources == nil {
		a.Resources = &types.ServiceResources{
			Requests: types.ServiceResourceQuantities{CPU: "100m", Memory: "128Mi"},
			Limits:   types.ServiceResourceQuantities{CPU: "500m", Memory: "512Mi"},
		}
	}
	if a.Probe != nil && a.Probe.Port == 0 {
		p := *a.Probe
		p.Port = a.Port
		a.Probe = &p
	}
	// Copy before defaulting: App is taken by value but a slice header is not, so writing through
	// a.Sidecars[i] would mutate the caller's slice (same reason Probe is copied above).
	if len(a.Sidecars) > 0 {
		sidecars := make([]Sidecar, len(a.Sidecars))
		copy(sidecars, a.Sidecars)
		for i := range sidecars {
			if sidecars[i].Resources == nil {
				sidecars[i].Resources = defaultSidecarResources()
			}
		}
		a.Sidecars = sidecars
	}
	return a
}

var tmpl = template.Must(template.New("app").Parse(`
{{- if or .ServiceAccountAnnotations .ServiceAccountLabels -}}
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ .ServiceAccount }}
  namespace: {{ .Namespace }}
  {{- if .ServiceAccountLabels }}
  labels:
    {{- range $k, $v := .ServiceAccountLabels }}
    {{ $k }}: {{ printf "%q" $v }}
    {{- end }}
  {{- end }}
  {{- if .ServiceAccountAnnotations }}
  annotations:
    {{- range $k, $v := .ServiceAccountAnnotations }}
    {{ $k }}: {{ printf "%q" $v }}
    {{- end }}
  {{- end }}
---
{{ end -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
    app.kubernetes.io/managed-by: alethia
spec:
  replicas: {{ .Replicas }}
  selector:
    matchLabels:
      app.kubernetes.io/name: {{ .Name }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ .Name }}
        {{- range $k, $v := .PodLabels }}
        {{ $k }}: {{ printf "%q" $v }}
        {{- end }}
    spec:
      {{- if .ServiceAccount }}
      serviceAccountName: {{ .ServiceAccount }}
      {{- end }}
      {{- if .ImagePullSecrets }}
      imagePullSecrets:
        {{- range .ImagePullSecrets }}
        - name: {{ . }}
        {{- end }}
      {{- end }}
      containers:
        - name: {{ .Name }}
          image: {{ printf "%q" .Image }}
          ports:
            - containerPort: {{ .Port }}
          {{- if or .Env .SecretEnv }}
          env:
            {{- range .Env }}
            - name: {{ printf "%q" .Name }}
              value: {{ printf "%q" .Value }}
            {{- end }}
            {{- range .SecretEnv }}
            - name: {{ printf "%q" .Env }}
              valueFrom:
                secretKeyRef:
                  name: {{ .SecretName }}
                  key: {{ .SecretKey }}
            {{- end }}
          {{- end }}
          resources:
            requests:
              cpu: {{ .Resources.Requests.CPU }}
              memory: {{ .Resources.Requests.Memory }}
            limits:
              cpu: {{ .Resources.Limits.CPU }}
              memory: {{ .Resources.Limits.Memory }}
          {{- if .Probe }}
          readinessProbe:
            {{- if eq .Probe.Type "http" }}
            httpGet:
              path: {{ if .Probe.Path }}{{ .Probe.Path }}{{ else }}/{{ end }}
              port: {{ .Probe.Port }}
            {{- else }}
            tcpSocket:
              port: {{ .Probe.Port }}
            {{- end }}
          livenessProbe:
            {{- if eq .Probe.Type "http" }}
            httpGet:
              path: {{ if .Probe.Path }}{{ .Probe.Path }}{{ else }}/{{ end }}
              port: {{ .Probe.Port }}
            {{- else }}
            tcpSocket:
              port: {{ .Probe.Port }}
            {{- end }}
          {{- end }}
          securityContext:
            runAsNonRoot: true
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop:
                - ALL
        {{- range .Sidecars }}
        - name: {{ .Name }}
          image: {{ printf "%q" .Image }}
          {{- if .Args }}
          args:
            {{- range .Args }}
            - {{ printf "%q" . }}
            {{- end }}
          {{- end }}
          {{- if .Env }}
          env:
            {{- range .Env }}
            - name: {{ printf "%q" .Name }}
              value: {{ printf "%q" .Value }}
            {{- end }}
          {{- end }}
          {{- if .Ports }}
          ports:
            {{- range .Ports }}
            - containerPort: {{ . }}
            {{- end }}
          {{- end }}
          {{- if .Mounts }}
          volumeMounts:
            {{- range .Mounts }}
            - name: {{ .Name }}
              mountPath: {{ .MountPath }}
              {{- if .ReadOnly }}
              readOnly: true
              {{- end }}
            {{- end }}
          {{- end }}
          resources:
            requests:
              cpu: {{ .Resources.Requests.CPU }}
              memory: {{ .Resources.Requests.Memory }}
            limits:
              cpu: {{ .Resources.Limits.CPU }}
              memory: {{ .Resources.Limits.Memory }}
          securityContext:
            runAsNonRoot: true
            {{- if .RunAsUser }}
            runAsUser: {{ .RunAsUser }}
            runAsGroup: {{ .RunAsUser }}
            {{- end }}
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop:
                - ALL
        {{- end }}
      {{- if .Volumes }}
      volumes:
        {{- range .Volumes }}
        - name: {{ .Name }}
          emptyDir: {}
        {{- end }}
      {{- end }}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
spec:
  selector:
    app.kubernetes.io/name: {{ .Name }}
  ports:
    - port: 80
      targetPort: {{ .Port }}
      protocol: TCP
{{- if .Host }}
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
  {{- if .IngressAnnotations }}
  annotations:
    {{- range $k, $v := .IngressAnnotations }}
    {{ $k }}: {{ printf "%q" $v }}
    {{- end }}
  {{- end }}
spec:
  {{- if .IngressClassName }}
  ingressClassName: {{ .IngressClassName }}
  {{- end }}
  rules:
    - host: {{ printf "%q" .Host }}
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: {{ .Name }}
                port:
                  number: 80
{{- end }}
`))

// imageRefRe is the OCI image-reference charset: registry host (with optional :port), path
// components, and an optional `:tag` or `@sha256:digest`. Deliberately a CHARSET-and-shape check,
// not a full distribution-spec parser — the property that matters here is that every rune it admits
// is inert in a YAML scalar, so no value can append keys to the container map.
//
// A leading rune is required so the empty string and a bare `:tag` are refused; the length cap is
// well above any real digest URI and keeps a pathological value out of a committed manifest.
var imageRefRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,511}$`)

// isValidImageRef reports whether s is a plausible, YAML-inert container image reference.
func isValidImageRef(s string) bool { return imageRefRe.MatchString(s) }

// RenderApp renders the Deployment (+ Service + optional Ingress) YAML for one app.
// An empty image is an ERROR, not a ":latest" default — a mutable/untagged image fails
// the elench verify gate (IMAGE-001), so fabricating one here would ship a broken app.
func RenderApp(app App) (string, error) {
	a := app.normalize()
	if a.Image == "" {
		return "", fmt.Errorf("render %s: no container image (repo-sourced services must be BUILT first — resolved_image is empty)", a.Name)
	}
	// FAIL CLOSED on values that cannot be what they claim to be. These reach a YAML document the
	// runner commits to the GitOps repo and ArgoCD syncs, and the console validates App.Image with
	// nothing but `z.string().min(1)` — no charset, no length (#2028).
	//
	// The template now quotes them as well, and that alone stops the injection. This is the second
	// layer, and it is the one that gives an operator a comprehensible error instead of a Deployment
	// that fails to sync for reasons nobody can read. It also holds if a future template edit drops
	// a `printf "%q"` — which is exactly how these two lines came to be unquoted while the env
	// values beside them were not.
	if !isValidImageRef(a.Image) {
		return "", fmt.Errorf("render %s: container image %q is not a valid image reference", a.Name, a.Image)
	}
	for _, s := range a.Sidecars {
		if !isValidImageRef(s.Image) {
			return "", fmt.Errorf("render %s: sidecar %s image %q is not a valid image reference", a.Name, s.Name, s.Image)
		}
	}
	if a.Host != "" && !isValidIngressHost(a.Host) {
		return "", fmt.Errorf("render %s: ingress host %q is not a valid hostname", a.Name, a.Host)
	}
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, a); err != nil {
		return "", fmt.Errorf("render %s: %w", a.Name, err)
	}
	return strings.TrimSpace(buf.String()) + "\n", nil
}

// FromServices builds Apps from the project's FIRST-CLASS services (vc.Services — the W1
// model), replacing the retired scanner-DetectedService path. Image precedence per
// service: ResolvedImage (the digest URI the W2 BUILD pushed) over Source.Image (the
// user's prebuilt image). There is NO ":latest" fallback — the retired scanner path's
// `<name>:latest` default is exactly what verify/k8s.go IMAGE-001 fails.
//
// Not everything renders: a repo-sourced service that has not been built yet has no image,
// and only type=="deployment" has a template today (job/cronjob/statefulset rendering is a
// follow-up lane). Those are returned in `skipped` (name: reason) so the caller REPORTS
// them — a silent drop would read as "deployed" when it wasn't.
//
// `keyless` is the per-binding decision record (#1511) for every database the operator marked
// `iam_auth`, wired or fail-closed. Note what it CANNOT contain: a service skipped above never
// reaches resolveBindings, so its keyless bindings produce no decision — the service's own skip
// reason is the honest record there, and inventing a decision for a workload that does not exist
// would be worse than its absence.
func FromServices(services []types.ProjectServiceConfig, opts Options) (apps []App, skipped []string, keyless []KeylessBindingDecision) {
	apps = make([]App, 0, len(services))
	// #2234: two services whose names normalize to one label render the same Deployment and the
	// same Service. #2054 stopped the second one overwriting the first's FILE; both files are now
	// written, but they still name ONE object, so ArgoCD applies both last-write-wins and a
	// workload is silently absent while the deploy reports success.
	//
	// Neither is rendered. Picking a winner would be picking arbitrarily — sort order, not intent —
	// and a user who sees one of two identically-named services deploy has no way to tell which.
	// Refusing both, loudly, is the only outcome that cannot be misread. cloud.ValidateConfig
	// refuses this upstream so a normal deploy never reaches here; this is the belt for any path
	// that does.
	collided := map[string]bool{}
	for _, c := range NameCollisions(serviceNames(services)) {
		for _, n := range c.Names {
			collided[n] = true
		}
		skipped = append(skipped, fmt.Sprintf(
			"%s: service names %s all normalize to the Kubernetes object name %q — they would render one Deployment and one Service between them, so none is deployed. Rename them so they differ by more than case, punctuation or their first %d characters.",
			c.Label, strings.Join(quoteAll(c.Names), ", "), c.Label, dnsLabelMaxLen))
	}
	for _, s := range services {
		name := dns1123(s.Name)
		if collided[s.Name] {
			continue // already reported above, as a group
		}
		if s.Type != "" && s.Type != "deployment" {
			skipped = append(skipped, fmt.Sprintf("%s: workload type %q has no manifest template yet", name, s.Type))
			continue
		}
		image := s.ResolvedImage
		if image == "" && s.Source.Kind == "image" {
			image = s.Source.Image
		}
		if image == "" {
			skipped = append(skipped, fmt.Sprintf("%s: repo-sourced service not built yet (resolved_image empty)", name))
			continue
		}
		port := 0
		if len(s.Ports) > 0 {
			port = s.Ports[0].ContainerPort
		}
		ingClass, ingAnn := ingressExposure(opts)
		host := ""
		if opts.Domain != "" {
			host = name + "." + opts.Domain
		}
		// W3 — resolve the service's bindings into env: endpoint/port as values (from tofu
		// outputs), credentials as secretKeyRef. User-authored env comes first, then binding env.
		// A non-secret facet that can't be resolved is REPORTED (not injected empty) so the caller
		// surfaces it alongside the skipped-service reasons — the app still renders (a missing
		// required env fails loudly at boot; an empty one would silently connect to nothing).
		binds := resolveBindings(s.Name, opts, s.Bindings)
		skipped = append(skipped, binds.unresolved...)
		keyless = append(keyless, binds.keyless...)
		env := append(append(make([]types.ServiceEnvVar, 0, len(s.Env)+len(binds.env)), s.Env...), binds.env...)
		// A keyless binding overrides the ServiceAccount with the Workload-Identity KSA it emits;
		// otherwise the app keeps opts.ServiceAccount (a chart-created KSA, assumed to exist).
		sa := opts.ServiceAccount
		if binds.saName != "" {
			sa = binds.saName
		}
		apps = append(apps, App{
			Name:                      name,
			Namespace:                 opts.Namespace,
			Image:                     image,
			Port:                      port,
			Replicas:                  s.Replicas,
			Host:                      host,
			IngressClassName:          ingClass,
			IngressAnnotations:        ingAnn,
			ServiceAccount:            sa,
			ServiceAccountAnnotations: binds.saAnnotations,
			ServiceAccountLabels:      binds.saLabels,
			PodLabels:                 binds.podLabels,
			Env:                       env,
			SecretEnv:                 binds.secretEnv,
			Sidecars:                  binds.sidecars,
			Volumes:                   binds.volumes,
			ImagePullSecrets:          opts.ImagePullSecrets,
			Resources:                 s.Resources,
			Probe:                     s.Probe,
		})
	}
	return apps, skipped, keyless
}
