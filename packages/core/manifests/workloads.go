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
	// IngressTLSSecret is the Secret the Ingress serves its certificate from (cert-manager writes it
	// on Azure and Hetzner). Empty → no `spec.tls`, as on AWS (the ALB holds the ACM certificate).
	IngressTLSSecret string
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
	// SecretEnvStore, when set, renders the service's own SecretStore and ExternalSecret for its secret
	// environment variables after the workload (secret_env.go). Nil → not rendered (output
	// byte-identical to an app without secret variables).
	SecretEnvStore *secretEnvStoreSpec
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
	// Probe is the legacy single probe, rendered as both readiness and liveness wherever the split
	// probe below is nil; nil → none.
	Probe *types.ServiceProbe

	// Kind is the workload kind: deployment (also ""), job or cronjob (#10681). statefulset has no
	// template; RenderApp refuses it.
	Kind types.ServiceWorkloadType
	// Ports are every container port the workload declares. Empty → one port, Port. Port stays the
	// first port: it is the one the Service answers on port 80, as it always was.
	Ports []types.ServicePort
	// ReadinessProbe / LivenessProbe are the split probes; each nil one falls back to Probe. Rendered
	// on a deployment only: a job's pod serves no traffic and is not restarted in place.
	ReadinessProbe *types.ServiceProbe
	LivenessProbe  *types.ServiceProbe
	// DisruptionBudget renders a PodDisruptionBudget for a deployment. Nil → none AT THIS LAYER;
	// FromServices applies the design contract's default (types.DefaultServiceMaxUnavailable), so a
	// service that names no budget still gets one. Never rendered on a job or cron job.
	DisruptionBudget *types.ServiceDisruptionBudget
	// Autoscale renders a HorizontalPodAutoscaler for a deployment, and then the Deployment carries no
	// `replicas`, so Argo CD and the autoscaler never fight over it. Nil → Replicas pods, fixed.
	Autoscale *types.ServiceAutoscale
	// Schedule is a cron job's schedule (five cron fields or a macro), read in UTC. Required on a
	// cron job; RenderApp refuses one without it.
	Schedule string
	// Retries is a job's or cron job's backoffLimit. Nil → types.DefaultServiceRetries.
	Retries *int
}

// The workload-shape defaults #10681 states, each with the reason it is what it is.
const (
	// cronJobConcurrencyPolicy: a run that is still going when the next is due is not doubled up. A
	// heartbeat or a report that overlaps itself writes twice; Forbid skips the late one, and the
	// skip is what an alert on missed runs (OBS-ALERTS) reads.
	cronJobConcurrencyPolicy = "Forbid"
	// cronJobStartingDeadlineSeconds: a run that could not start within 5 minutes of its time counts
	// as MISSED rather than starting late. Without a deadline the controller also stops scheduling
	// after 100 missed runs, silently; with one it only counts misses inside this window.
	cronJobStartingDeadlineSeconds = 300
	// cronJobHistoryLimit keeps the last 3 successful and the last 3 failed runs (and their pods), so
	// the dock can show the last runs and a failed run's exit code and last log lines stay readable.
	cronJobHistoryLimit = 3
	// cronJobTimeZone makes the schedule mean UTC on every cloud, whatever zone the controller runs in.
	cronJobTimeZone = "Etc/UTC"
	// cronJobNameMaxLen: the CronJob controller appends an 11-character suffix to each Job it creates,
	// and the Job name must stay a 63-character label.
	cronJobNameMaxLen = 52
	// jobSyncOptions lets Argo CD re-run a changed Job. A Job's pod template is immutable, so a new
	// image would otherwise fail every sync with "field is immutable"; Replace+Force deletes and
	// recreates it. An unchanged Job is never re-synced, so it does not re-run on its own.
	jobSyncOptions = "Replace=true,Force=true"
)

// cronScheduleRe is the schedule shape both languages accept: five cron fields, or one macro. It is
// the console's CRON_RE (apps/console/lib/validations/design-contract.ts), character for character.
var cronScheduleRe = regexp.MustCompile(`^(@(yearly|annually|monthly|weekly|daily|hourly)|[0-9A-Za-z*?,/-]+( [0-9A-Za-z*?,/-]+){4})$`)

// probePathRe is an HTTP probe path: a leading slash, then URL path and query characters only. No
// space, quote-at-start, newline or `#`, so the value is inert in the YAML scalar it is written into
// unquoted (the pre-split template wrote it that way, and changing the quoting would move every
// golden). Shared with the console (PROBE_PATH_RE), which refuses the same values.
var probePathRe = regexp.MustCompile(`^/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,1000}$`)

// portNameRe is a Kubernetes port name (IANA_SVC_NAME): at most 15 lowercase letters, digits and
// hyphens, starting and ending alphanumeric. A name that is not one is left off (and reported by
// FromServices) rather than written into a manifest the API server would refuse.
var portNameRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$`)

// isValidPortName reports whether s is a Kubernetes port name: IANA_SVC_NAME, with a letter and no
// double hyphen.
func isValidPortName(s string) bool {
	return portNameRe.MatchString(s) && strings.ContainsAny(s, "abcdefghijklmnopqrstuvwxyz") && !strings.Contains(s, "--")
}

// IsValidCronSchedule reports whether s is a schedule the renderer accepts (see cronScheduleRe).
func IsValidCronSchedule(s string) bool { return cronScheduleRe.MatchString(s) }

// IsValidProbePath reports whether s is an HTTP probe path the renderer accepts (see probePathRe).
func IsValidProbePath(s string) bool { return probePathRe.MatchString(s) }

// RenderedName is the Kubernetes object name a service's name renders to (the same rule FromServices
// and RenderApp apply), so a validator can measure what will actually be written.
func RenderedName(s string) string {
	if n := dns1123(s); n != "" {
		return n
	}
	return "app"
}

// CronJobNameMaxLen is the longest rendered name a cron job may have (see cronJobNameMaxLen).
const CronJobNameMaxLen = cronJobNameMaxLen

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
	if a.Replicas == 0 {
		a.Replicas = 2
	}
	if a.Resources == nil {
		a.Resources = &types.ServiceResources{
			Requests: types.ServiceResourceQuantities{CPU: "100m", Memory: "128Mi"},
			Limits:   types.ServiceResourceQuantities{CPU: "500m", Memory: "512Mi"},
		}
	}
	if a.Kind == "" {
		a.Kind = types.ServiceWorkloadTypeDeployment
	}
	if a.Port == 0 && len(a.Ports) > 0 {
		a.Port = a.Ports[0].ContainerPort
	}
	if a.Port == 0 {
		a.Port = 8080
	}
	a.Probe = probeWithPort(a.Probe, a.Port)
	a.ReadinessProbe = probeWithPort(a.ReadinessProbe, a.Port)
	a.LivenessProbe = probeWithPort(a.LivenessProbe, a.Port)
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

// probeWithPort returns a copy of p whose port defaults to the workload's first port, or nil. A copy,
// because App is taken by value but the probe is a pointer the caller still holds.
func probeWithPort(p *types.ServiceProbe, port int) *types.ServiceProbe {
	if p == nil {
		return nil
	}
	c := *p
	if c.Port == 0 {
		c.Port = port
	}
	return &c
}

// orProbe returns split when set, else the legacy probe.
func orProbe(split, legacy *types.ServiceProbe) *types.ServiceProbe {
	if split != nil {
		return split
	}
	return legacy
}

// containerPortView is one containerPort entry as the template writes it.
type containerPortView struct {
	Number int
	Name   string
	UDP    bool
}

// servicePortView is one Service port entry as the template writes it.
type servicePortView struct {
	Port     int
	Target   int
	Protocol string
	Name     string
}

// isUDP reports whether a declared port is UDP; every other value (including "") is TCP.
func isUDP(p types.ServicePort) bool { return strings.EqualFold(p.Protocol, "UDP") }

// declaredPorts is the workload's port list: Ports, or the single Port when none is declared.
func (a App) declaredPorts() []types.ServicePort {
	if len(a.Ports) > 0 {
		return a.Ports
	}
	return []types.ServicePort{{ContainerPort: a.Port}}
}

// containerPorts lists the container's ports: every declared one, once per number and protocol, with
// its name when it is a valid Kubernetes port name and not already taken.
func (a App) containerPorts() []containerPortView {
	out := []containerPortView{}
	seen := map[string]bool{}
	names := map[string]bool{}
	for _, p := range a.declaredPorts() {
		key := fmt.Sprintf("%d/%t", p.ContainerPort, isUDP(p))
		if p.ContainerPort < 1 || p.ContainerPort > 65535 || seen[key] {
			continue
		}
		seen[key] = true
		v := containerPortView{Number: p.ContainerPort, UDP: isUDP(p)}
		if isValidPortName(p.Name) && !names[p.Name] {
			v.Name = p.Name
			names[p.Name] = true
		}
		out = append(out, v)
	}
	return out
}

// servicePorts lists the Service's ports. The first port answers on 80, as it always has; every other
// port answers on its own number. With more than one port each is named (its own name, else
// <protocol>-<number>), because the API server requires names on a multi-port Service. A port whose
// Service number is already taken (a second port 80) is left off the Service; ValidateConfig refuses
// that design before it gets here.
func (a App) servicePorts() []servicePortView {
	cps := a.containerPorts()
	out := []servicePortView{}
	taken := map[string]bool{}
	names := map[string]bool{}
	for i, p := range cps {
		proto := "TCP"
		if p.UDP {
			proto = "UDP"
		}
		port := p.Number
		if i == 0 {
			port = 80
		}
		key := fmt.Sprintf("%d/%s", port, proto)
		if taken[key] {
			continue
		}
		taken[key] = true
		v := servicePortView{Port: port, Target: p.Number, Protocol: proto}
		if len(cps) > 1 {
			v.Name = p.Name
			if v.Name == "" || names[v.Name] {
				v.Name = strings.ToLower(proto) + "-" + fmt.Sprint(p.Number)
			}
			names[v.Name] = true
		}
		out = append(out, v)
	}
	return out
}

// backoffLimit is a job's retry count: Retries, else Kubernetes' own default.
func (a App) backoffLimit() int {
	if a.Retries != nil {
		return *a.Retries
	}
	return types.DefaultServiceRetries
}

// podView is what the pod-spec template reads: the app, plus what its kind decides.
type podView struct {
	App
	// Job is true for a job or a cron job's pod: restartPolicy Never, native sidecars, the failure
	// message policy, and no probes.
	Job            bool
	Readiness      *types.ServiceProbe
	Liveness       *types.ServiceProbe
	ContainerPorts []containerPortView
	// NativeSidecars (a job's pod) and PlainSidecars (a deployment's) are the same Sidecars, marked
	// for where the template writes them.
	NativeSidecars []sidecarView
	PlainSidecars  []sidecarView
}

// sidecarView is one sidecar as the "sidecar" template writes it; Native adds restartPolicy Always.
type sidecarView struct {
	S      Sidecar
	Native bool
}

// workloadView is what the outer template reads.
type workloadView struct {
	App
	Pod          string
	ServicePorts []servicePortView
	BackoffLimit int
	// Fixed shape values, exposed so the template states them once.
	SyncOptions             string
	ConcurrencyPolicy       string
	StartingDeadlineSeconds int
	HistoryLimit            int
	TimeZone                string
}

// indent prefixes every non-empty line of s with n spaces.
func indent(s string, n int) string {
	pad := strings.Repeat(" ", n)
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if l != "" {
			lines[i] = pad + l
		}
	}
	return strings.Join(lines, "\n")
}

// podTmpl renders a pod spec at indent 0; RenderApp indents it under the workload's template. It is
// the pre-#10681 Deployment pod spec moved here unchanged, plus what a job's pod needs: restartPolicy
// Never (each failed attempt keeps its own pod, so its exit code and logs stay readable), the keyless
// sidecars as NATIVE sidecars (an init container with restartPolicy Always, which the kubelet stops
// when the main container exits — a plain sidecar container would keep a job's pod running for
// ever), terminationMessagePolicy FallbackToLogsOnError (a container that fails without writing a
// termination message gets the tail of its log as one, readable from the pod's status next to the
// exit code), and no probes.
var podTmpl = template.Must(template.New("pod").Parse(`
{{- define "probe" }}
      {{- if eq .Type "http" }}
      httpGet:
        path: {{ if .Path }}{{ .Path }}{{ else }}/{{ end }}
        port: {{ .Port }}
      {{- else }}
      tcpSocket:
        port: {{ .Port }}
      {{- end }}
      {{- if .InitialDelaySeconds }}
      initialDelaySeconds: {{ .InitialDelaySeconds }}
      {{- end }}
      {{- if .PeriodSeconds }}
      periodSeconds: {{ .PeriodSeconds }}
      {{- end }}
      {{- if .FailureThreshold }}
      failureThreshold: {{ .FailureThreshold }}
      {{- end }}
{{- end }}
{{- define "sidecar" }}
  - name: {{ .S.Name }}
    image: {{ printf "%q" .S.Image }}
    {{- if .Native }}
    restartPolicy: Always
    {{- end }}
    {{- if .S.Args }}
    args:
      {{- range .S.Args }}
      - {{ printf "%q" . }}
      {{- end }}
    {{- end }}
    {{- if .S.Env }}
    env:
      {{- range .S.Env }}
      - name: {{ printf "%q" .Name }}
        value: {{ printf "%q" .Value }}
      {{- end }}
    {{- end }}
    {{- if .S.Ports }}
    ports:
      {{- range .S.Ports }}
      - containerPort: {{ . }}
      {{- end }}
    {{- end }}
    {{- if .S.Mounts }}
    volumeMounts:
      {{- range .S.Mounts }}
      - name: {{ .Name }}
        mountPath: {{ .MountPath }}
        {{- if .ReadOnly }}
        readOnly: true
        {{- end }}
      {{- end }}
    {{- end }}
    resources:
      requests:
        cpu: {{ .S.Resources.Requests.CPU }}
        memory: {{ .S.Resources.Requests.Memory }}
      limits:
        cpu: {{ .S.Resources.Limits.CPU }}
        memory: {{ .S.Resources.Limits.Memory }}
    securityContext:
      runAsNonRoot: true
      {{- if .S.RunAsUser }}
      runAsUser: {{ .S.RunAsUser }}
      runAsGroup: {{ .S.RunAsUser }}
      {{- end }}
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities:
        drop:
          - ALL
{{- end }}
{{- if .Job }}
restartPolicy: Never
{{- end }}
{{- if .ServiceAccount }}
serviceAccountName: {{ .ServiceAccount }}
{{- end }}
{{- if .ImagePullSecrets }}
imagePullSecrets:
  {{- range .ImagePullSecrets }}
  - name: {{ . }}
  {{- end }}
{{- end }}
{{- if and .Job .Sidecars }}
initContainers:
  {{- range .NativeSidecars }}
  {{- template "sidecar" . }}
  {{- end }}
{{- end }}
containers:
  - name: {{ .Name }}
    image: {{ printf "%q" .Image }}
    {{- if .ContainerPorts }}
    ports:
      {{- range .ContainerPorts }}
      - containerPort: {{ .Number }}
        {{- if .Name }}
        name: {{ .Name }}
        {{- end }}
        {{- if .UDP }}
        protocol: UDP
        {{- end }}
      {{- end }}
    {{- end }}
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
    {{- with .Readiness }}
    readinessProbe:
      {{- template "probe" . }}
    {{- end }}
    {{- with .Liveness }}
    livenessProbe:
      {{- template "probe" . }}
    {{- end }}
    {{- if .Job }}
    terminationMessagePolicy: FallbackToLogsOnError
    {{- end }}
    securityContext:
      runAsNonRoot: true
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities:
        drop:
          - ALL
  {{- if not .Job }}
  {{- range .PlainSidecars }}
  {{- template "sidecar" . }}
  {{- end }}
  {{- end }}
{{- if .Volumes }}
volumes:
  {{- range .Volumes }}
  - name: {{ .Name }}
    emptyDir: {}
  {{- end }}
{{- end }}
`))

// tmpl renders the workload's objects around the pod spec podTmpl rendered (.Pod, already indented).
// The Deployment / Service / Ingress text is the pre-#10681 template, unchanged except that
// `replicas` is left out under an autoscaler and the Service lists every declared port.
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
{{ if eq .Kind "job" -}}
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
    app.kubernetes.io/managed-by: alethia
  annotations:
    argocd.argoproj.io/sync-options: {{ .SyncOptions }}
spec:
  backoffLimit: {{ .BackoffLimit }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ .Name }}
        {{- range $k, $v := .PodLabels }}
        {{ $k }}: {{ printf "%q" $v }}
        {{- end }}
    spec:
{{ .Pod }}
{{- else if eq .Kind "cronjob" -}}
apiVersion: batch/v1
kind: CronJob
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
    app.kubernetes.io/managed-by: alethia
spec:
  schedule: {{ printf "%q" .Schedule }}
  timeZone: {{ .TimeZone }}
  concurrencyPolicy: {{ .ConcurrencyPolicy }}
  startingDeadlineSeconds: {{ .StartingDeadlineSeconds }}
  successfulJobsHistoryLimit: {{ .HistoryLimit }}
  failedJobsHistoryLimit: {{ .HistoryLimit }}
  jobTemplate:
    metadata:
      labels:
        app.kubernetes.io/name: {{ .Name }}
        app.kubernetes.io/managed-by: alethia
    spec:
      backoffLimit: {{ .BackoffLimit }}
      template:
        metadata:
          labels:
            app.kubernetes.io/name: {{ .Name }}
            {{- range $k, $v := .PodLabels }}
            {{ $k }}: {{ printf "%q" $v }}
            {{- end }}
        spec:
{{ .Pod }}
{{- else -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
    app.kubernetes.io/managed-by: alethia
spec:
  {{- if not .Autoscale }}
  replicas: {{ .Replicas }}
  {{- end }}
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
{{ .Pod }}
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
    {{- range .ServicePorts }}
    - port: {{ .Port }}
      targetPort: {{ .Target }}
      protocol: {{ .Protocol }}
      {{- if .Name }}
      name: {{ .Name }}
      {{- end }}
    {{- end }}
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
  {{- if .IngressTLSSecret }}
  tls:
    - hosts:
        - {{ printf "%q" .Host }}
      secretName: {{ .IngressTLSSecret }}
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
{{- with .DisruptionBudget }}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ $.Name }}
  namespace: {{ $.Namespace }}
  labels:
    app.kubernetes.io/name: {{ $.Name }}
    app.kubernetes.io/managed-by: alethia
spec:
  maxUnavailable: {{ .MaxUnavailable }}
  selector:
    matchLabels:
      app.kubernetes.io/name: {{ $.Name }}
{{- end }}
{{- with .Autoscale }}
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ $.Name }}
  namespace: {{ $.Namespace }}
  labels:
    app.kubernetes.io/name: {{ $.Name }}
    app.kubernetes.io/managed-by: alethia
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ $.Name }}
  minReplicas: {{ .MinReplicas }}
  maxReplicas: {{ .MaxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ .CPUTargetPercent }}
{{- end }}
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
	if err := checkWorkloadShape(a); err != nil {
		return "", fmt.Errorf("render %s: %w", a.Name, err)
	}
	if a.Kind == types.ServiceWorkloadTypeDeployment {
		for _, p := range []*types.ServiceProbe{orProbe(a.ReadinessProbe, a.Probe), orProbe(a.LivenessProbe, a.Probe)} {
			if p != nil && p.Path != "" && !isYAMLInertProbePath(p.Path) {
				return "", fmt.Errorf("render %s: probe path %q is not a valid URL path", a.Name, p.Path)
			}
		}
	}
	out, err := renderWorkload(a)
	if err != nil || a.SecretEnvStore == nil {
		return out, err
	}
	objs, err := renderSecretEnvObjects(a)
	if err != nil {
		return "", err
	}
	return out + "---\n" + objs, nil
}

// renderWorkload executes the templates for a normalized App whose values RenderApp has already
// checked. Split out so a test can drive the templates with a value the checks would refuse, and
// prove the quoting holds on its own.
func renderWorkload(a App) (string, error) {
	job := a.Kind == types.ServiceWorkloadTypeJob || a.Kind == types.ServiceWorkloadTypeCronjob
	pv := podView{App: a, Job: job}
	if job {
		// A job serves no traffic (no Service) and is not restarted in place, so neither probe means
		// anything on its pod; the legacy probe a design may still carry is not rendered there.
		// Its ports are written only when the design declares some.
		if len(a.Ports) > 0 {
			pv.ContainerPorts = a.containerPorts()
		}
		for _, s := range a.Sidecars {
			pv.NativeSidecars = append(pv.NativeSidecars, sidecarView{S: s, Native: true})
		}
	} else {
		pv.Readiness = orProbe(a.ReadinessProbe, a.Probe)
		pv.Liveness = orProbe(a.LivenessProbe, a.Probe)
		pv.ContainerPorts = a.containerPorts()
		for _, s := range a.Sidecars {
			pv.PlainSidecars = append(pv.PlainSidecars, sidecarView{S: s})
		}
	}
	var pod, buf bytes.Buffer
	err := podTmpl.Execute(&pod, pv)
	depth := 6 // Deployment and Job: spec.template.spec
	if a.Kind == types.ServiceWorkloadTypeCronjob {
		depth = 10 // spec.jobTemplate.spec.template.spec
	}
	wv := workloadView{
		App:                     a,
		Pod:                     indent(strings.TrimSpace(pod.String()), depth),
		ServicePorts:            a.servicePorts(),
		BackoffLimit:            a.backoffLimit(),
		SyncOptions:             jobSyncOptions,
		ConcurrencyPolicy:       cronJobConcurrencyPolicy,
		StartingDeadlineSeconds: cronJobStartingDeadlineSeconds,
		HistoryLimit:            cronJobHistoryLimit,
		TimeZone:                cronJobTimeZone,
	}
	if job {
		wv.DisruptionBudget, wv.Autoscale = nil, nil
	}
	if err == nil {
		err = tmpl.Execute(&buf, wv)
	}
	if err != nil {
		return "", fmt.Errorf("render %s: %w", a.Name, err)
	}
	return strings.TrimSpace(buf.String()) + "\n", nil
}

// legacyProbePathRe is what a probe path may hold and still be inert in the unquoted YAML scalar the
// template writes: URL path and query characters only, starting with a slash or an alphanumeric. It
// admits the legacy single probe's paths (which never had to start with a slash); the split probes
// are held to probePathRe by ValidateConfig and the console.
var legacyProbePathRe = regexp.MustCompile(`^[A-Za-z0-9/][A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,1000}$`)

// isYAMLInertProbePath reports whether a probe path can be written unquoted without changing the
// document's structure.
func isYAMLInertProbePath(s string) bool { return legacyProbePathRe.MatchString(s) }

// checkWorkloadShape refuses a workload the template would render wrongly: a kind with no template,
// a cron job with no (or a malformed) schedule or an over-long name, a negative retry count, a
// disruption budget of 0, or an autoscaler whose range cannot hold. FromServices reports the same
// cases as skipped services before they reach here (workloadSkipReason); this is the belt for a
// caller that builds an App itself.
func checkWorkloadShape(a App) error {
	switch a.Kind {
	case types.ServiceWorkloadTypeDeployment, types.ServiceWorkloadTypeJob:
	case types.ServiceWorkloadTypeCronjob:
		if !IsValidCronSchedule(a.Schedule) {
			return fmt.Errorf("cron job schedule %q is not five cron fields or a macro", a.Schedule)
		}
		if len(a.Name) > cronJobNameMaxLen {
			return fmt.Errorf("cron job name is %d characters; at most %d fit", len(a.Name), cronJobNameMaxLen)
		}
	case types.ServiceWorkloadTypeStatefulset:
		return fmt.Errorf("workload type %q has no manifest template", a.Kind)
	default:
		return fmt.Errorf("%q is not a workload type", a.Kind)
	}
	if a.Retries != nil && *a.Retries < 0 {
		return fmt.Errorf("retries is %d; it cannot be negative", *a.Retries)
	}
	if a.Kind != types.ServiceWorkloadTypeDeployment {
		return nil
	}
	if b := a.DisruptionBudget; b != nil && b.MaxUnavailable < 1 {
		return fmt.Errorf("%s", types.DisruptionBudgetZeroReason)
	}
	if s := a.Autoscale; s != nil && (s.MinReplicas < 1 || s.MaxReplicas < s.MinReplicas || s.CPUTargetPercent < 1 || s.CPUTargetPercent > 100) {
		return fmt.Errorf("autoscale range min %d / max %d / cpu %d%% cannot hold", s.MinReplicas, s.MaxReplicas, s.CPUTargetPercent)
	}
	return nil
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
	// #10685: which services are public and at what host, decided for the list as a whole (two
	// services on one host both go without), before any is rendered.
	ingresses, ingressWarnings := planIngresses(services, opts.Domain)
	skipped = append(skipped, ingressWarnings...)
	for i, s := range services {
		name := dns1123(s.Name)
		if collided[s.Name] {
			continue // already reported above, as a group
		}
		if reason := workloadSkipReason(name, s); reason != "" {
			skipped = append(skipped, fmt.Sprintf("%s: %s", name, reason))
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
		skipped = append(skipped, portNameWarnings(name, s.Ports)...)
		kind := s.Type
		if kind == "" {
			kind = types.ServiceWorkloadTypeDeployment
		}
		// The design contract: a deployment that names no disruption budget gets
		// DefaultServiceMaxUnavailable. A job or cron job never gets one, nor an autoscaler.
		var budget *types.ServiceDisruptionBudget
		var autoscale *types.ServiceAutoscale
		if kind == types.ServiceWorkloadTypeDeployment {
			budget = s.DisruptionBudget
			if budget == nil {
				budget = &types.ServiceDisruptionBudget{MaxUnavailable: types.DefaultServiceMaxUnavailable}
			}
			autoscale = s.Autoscale
		}
		// A private service, a job, or one whose host another service also claims gets no Ingress:
		// its Service stays ClusterIP, reachable only inside the cluster.
		host, ingClass, ingTLS := "", "", ""
		var ingAnn map[string]string
		if ing, ok := ingresses[i]; ok {
			host = ing.host
			if keepsLegacyIngress(opts, s, name) {
				ingClass, ingAnn = legacyIngressExposure(opts)
			} else {
				ingClass, ingAnn, ingTLS = ingressExposure(opts, name, ing.order)
			}
		}
		// W3 — resolve the service's bindings into env: endpoint/port as values (from tofu
		// outputs), credentials as secretKeyRef. User-authored env comes first, then binding env.
		// A non-secret facet that can't be resolved is REPORTED (not injected empty) so the caller
		// surfaces it alongside the skipped-service reasons — the app still renders (a missing
		// required env fails loudly at boot; an empty one would silently connect to nothing).
		binds := resolveBindings(s.Name, opts, s.Bindings)
		// Secret environment variables (#10684): the service's own identity reads them through its own
		// SecretStore. A service with none takes no part of this (secret_env.go).
		secretStore := mergeSecretEnvResolution(&binds, resolveSecretEnv(s, opts), s.Name)
		skipped = append(skipped, binds.unresolved...)
		keyless = append(keyless, binds.keyless...)
		env := append(append(make([]types.ServiceEnvVar, 0, len(s.Env)+len(binds.env)), s.Env...), binds.env...)
		env = appendUnsetEnv(env, binds.conventionalEnv)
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
			IngressTLSSecret:          ingTLS,
			ServiceAccount:            sa,
			ServiceAccountAnnotations: binds.saAnnotations,
			ServiceAccountLabels:      binds.saLabels,
			PodLabels:                 binds.podLabels,
			Env:                       env,
			SecretEnv:                 binds.secretEnv,
			SecretEnvStore:            secretStore,
			Sidecars:                  binds.sidecars,
			Volumes:                   binds.volumes,
			ImagePullSecrets:          opts.ImagePullSecrets,
			Resources:                 s.Resources,
			Probe:                     s.Probe,
			Kind:                      kind,
			Ports:                     s.Ports,
			ReadinessProbe:            s.ReadinessProbe,
			LivenessProbe:             s.LivenessProbe,
			DisruptionBudget:          budget,
			Autoscale:                 autoscale,
			Schedule:                  s.Schedule,
			Retries:                   s.Retries,
		})
	}
	return apps, skipped, keyless
}

// appendUnsetEnv adds each conventional variable whose name the container does not already set —
// the service's own env and its bindings' injections win, and no name is rendered twice.
func appendUnsetEnv(env, conventional []types.ServiceEnvVar) []types.ServiceEnvVar {
	set := make(map[string]bool, len(env))
	for _, e := range env {
		set[e.Name] = true
	}
	for _, e := range conventional {
		if !set[e.Name] {
			set[e.Name] = true
			env = append(env, e)
		}
	}
	return env
}

// workloadSkipReason says why a service's workload cannot be rendered, or "". Each reason is what the
// deploy reports; cloud.ValidateConfig refuses the same designs with the console's sentences first.
func workloadSkipReason(name string, s types.ProjectServiceConfig) string {
	switch s.Type {
	case "", types.ServiceWorkloadTypeDeployment:
		if b := s.DisruptionBudget; b != nil && b.MaxUnavailable < 1 {
			return "disruption budget: " + types.DisruptionBudgetZeroReason
		}
		if a := s.Autoscale; a != nil && (a.MinReplicas < 1 || a.MaxReplicas < a.MinReplicas || a.CPUTargetPercent < 1 || a.CPUTargetPercent > 100) {
			return fmt.Sprintf("autoscale range min %d / max %d / cpu %d%% cannot hold", a.MinReplicas, a.MaxReplicas, a.CPUTargetPercent)
		}
	case types.ServiceWorkloadTypeJob:
	case types.ServiceWorkloadTypeCronjob:
		if s.Schedule == "" {
			return "a cron job needs a schedule, and this one has none, so it is not deployed"
		}
		if !IsValidCronSchedule(s.Schedule) {
			return fmt.Sprintf("cron job schedule %q is not five cron fields or a macro, so it is not deployed", s.Schedule)
		}
		if len(name) > cronJobNameMaxLen {
			return fmt.Sprintf("a cron job's name can be at most %d characters (the Jobs it starts add 11), and %q has %d", cronJobNameMaxLen, name, len(name))
		}
	case types.ServiceWorkloadTypeStatefulset:
		return fmt.Sprintf("workload type %q has no manifest template yet", s.Type)
	default:
		return fmt.Sprintf("%q is not a workload type, so it is not deployed", s.Type)
	}
	if s.Retries != nil && *s.Retries < 0 {
		return fmt.Sprintf("retries is %d; it cannot be negative", *s.Retries)
	}
	return ""
}

// portNameWarnings lists, per service, each declared port name the renderer leaves off because it is
// not a Kubernetes port name (at most 15 lowercase letters, digits and hyphens). The port itself is
// still rendered; only the name is dropped, and FromServices' caller reports it.
func portNameWarnings(name string, ports []types.ServicePort) []string {
	var out []string
	for _, p := range ports {
		if p.Name != "" && !isValidPortName(p.Name) {
			out = append(out, fmt.Sprintf("%s: port %d's name %q is not a Kubernetes port name (at most 15 lowercase letters, digits and hyphens, with a letter), so the port is rendered without it", name, p.ContainerPort, p.Name))
		}
	}
	return out
}
