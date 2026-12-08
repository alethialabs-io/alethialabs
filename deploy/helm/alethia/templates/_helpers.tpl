{{/* Chart name, overridable via nameOverride. */}}
{{- define "alethia.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Fully-qualified release name. */}}
{{- define "alethia.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "alethia.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* Common labels. */}}
{{- define "alethia.labels" -}}
app.kubernetes.io/name: {{ include "alethia.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ include "alethia.tag" . | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{/* Per-component selector labels. Call with (dict "ctx" . "component" "console"). */}}
{{- define "alethia.selectorLabels" -}}
app.kubernetes.io/name: {{ include "alethia.name" .ctx }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/*
The instance's public origin. Required, http(s), no path: there is no hosted default to fall back to.
*/}}
{{- define "alethia.url" -}}
{{- $u := required "url is required: the instance's public origin, e.g. https://alethia.example.com" .Values.url -}}
{{- $p := urlParse $u -}}
{{- if not (has $p.scheme (list "http" "https")) -}}
{{- fail (printf "url must start with http:// or https:// (got %q)" $u) -}}
{{- end -}}
{{- if not $p.host -}}
{{- fail (printf "url has no host (got %q)" $u) -}}
{{- end -}}
{{- printf "%s://%s" $p.scheme $p.host -}}
{{- end -}}

{{/* The host part of url, for the Ingress rule. */}}
{{- define "alethia.host" -}}
{{- (urlParse (include "alethia.url" .)).hostname -}}
{{- end -}}

{{/*
The instance Secret: secrets.existingSecret when the operator brings one, else <release>-instance, which
the chart's secrets Job creates and tops up (templates/secrets-job.yaml). Helm never manages it.
*/}}
{{- define "alethia.secretName" -}}
{{- if .Values.secrets.existingSecret -}}
{{- .Values.secrets.existingSecret -}}
{{- else -}}
{{- if not .Values.rbac.create -}}
{{- fail "rbac.create=false needs secrets.existingSecret: the secrets Job that would create the instance Secret needs a Role" -}}
{{- end -}}
{{- printf "%s-instance" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* True when the chart generates the instance Secret (no existingSecret). */}}
{{- define "alethia.generatesSecret" -}}
{{- if not .Values.secrets.existingSecret -}}true{{- end -}}
{{- end -}}

{{/*
The instance secrets this chart's services read: the `required` entries of
deploy/selfhost/secrets.manifest whose consumers include postgres, migrate, app, runner or seaweedfs,
plus OPENFGA_DB_PASSWORD (consumers openfga-db, openfga-migrate, openfga) only when openfga.enabled.
deploy/helm/check.sh holds this list equal to the manifest, both ways.
*/}}
{{- define "alethia.instanceSecrets" -}}
BETTER_AUTH_SECRET CLI_JWT_SECRET ALETHIA_DB_PASSWORD ALETHIA_APP_DB_PASSWORD ALETHIA_CRED_ENCRYPTION_KEY ALETHIA_STORAGE_ACCESS_KEY_ID ALETHIA_STORAGE_SECRET_ACCESS_KEY ALETHIA_SNAPSHOT_HMAC_KEY ALETHIA_CRON_SECRET ALETHIA_RUNNER_BOOTSTRAP_TOKEN ALETHIA_OIDC_SIGNING_KEY ALETHIA_RECEIPT_SIGNING_KEY
{{- if include "alethia.openfgaEnabled" . }} OPENFGA_DB_PASSWORD{{ end }}
{{- end -}}

{{/*
True when the chart runs OpenFGA (openfga.enabled). OpenFGA is an Enterprise engine: the community
console image has none, so enabling it with edition=community fails the render rather than running an
engine nothing reads.
*/}}
{{- define "alethia.openfgaEnabled" -}}
{{- if .Values.openfga.enabled -}}
{{- if ne .Values.edition "enterprise" -}}
{{- fail "openfga.enabled needs edition=enterprise: the community console image has no OpenFGA engine" -}}
{{- end -}}
true
{{- end -}}
{{- end -}}

{{/* OpenFGA's HTTP API inside the cluster, which the console calls. */}}
{{- define "alethia.openfgaApiUrl" -}}
{{- printf "http://%s-openfga:8080" (include "alethia.fullname" .) -}}
{{- end -}}

{{/* OpenFGA's datastore host: the bundled openfga-postgres, or openfga.postgres.host. */}}
{{- define "alethia.openfgaPgHost" -}}
{{- if .Values.openfga.postgres.enabled -}}
{{- printf "%s-openfga-postgres" (include "alethia.fullname" .) -}}
{{- else -}}
{{- required "openfga.postgres.host is required when openfga.postgres.enabled=false" .Values.openfga.postgres.host -}}
{{- end -}}
{{- end -}}

{{/*
OpenFGA's datastore URI, composed in the container from OPENFGA_DB_PASSWORD, which must be declared
earlier in the same env list (as alethia.databaseUrl). No password is rendered.
*/}}
{{- define "alethia.openfgaDatastoreUri" -}}
{{- $p := .Values.openfga.postgres -}}
{{- printf "postgres://%s:$(OPENFGA_DB_PASSWORD)@%s:%d/%s?sslmode=%s" $p.user (include "alethia.openfgaPgHost" .) (int $p.port) $p.database $p.sslMode -}}
{{- end -}}

{{/* OpenFGA's datastore settings, for its migrate init container and its server. */}}
{{- define "alethia.openfgaDatastoreEnv" -}}
- name: OPENFGA_DATASTORE_ENGINE
  value: postgres
{{ include "alethia.secretEnv" (dict "ctx" . "name" "OPENFGA_DB_PASSWORD") }}
- name: OPENFGA_DATASTORE_URI
  value: {{ include "alethia.openfgaDatastoreUri" . | quote }}
{{- end -}}

{{/*
The console's OpenFGA settings, as compose sets them: the API URL whenever the chart runs OpenFGA, the
store (and model) once openfga.storeId names one. The console uses OpenFGA only with both set; until
then the Postgres engine stays in use.
*/}}
{{- define "alethia.consoleOpenfgaEnv" -}}
{{- if include "alethia.openfgaEnabled" . }}
- name: OPENFGA_API_URL
  value: {{ include "alethia.openfgaApiUrl" . | quote }}
{{- with .Values.openfga.storeId }}
- name: OPENFGA_STORE_ID
  value: {{ . | quote }}
{{- end }}
{{- with .Values.openfga.modelId }}
- name: OPENFGA_MODEL_ID
  value: {{ . | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/* One env entry read from the instance Secret. Call with (dict "ctx" . "name" "NAME"). */}}
{{- define "alethia.secretEnv" -}}
- name: {{ .name }}
  valueFrom:
    secretKeyRef:
      name: {{ include "alethia.secretName" .ctx }}
      key: {{ .name }}
{{- end -}}

{{/* Postgres host: the bundled service, or postgres.host. */}}
{{- define "alethia.pgHost" -}}
{{- if .Values.postgres.enabled -}}
{{- printf "%s-postgres" (include "alethia.fullname" .) -}}
{{- else -}}
{{- required "postgres.host is required when postgres.enabled=false" .Values.postgres.host -}}
{{- end -}}
{{- end -}}

{{/*
The database URLs, composed in the container from ALETHIA_DB_PASSWORD / ALETHIA_APP_DB_PASSWORD, which
must be declared earlier in the same env list. Kubernetes expands $(NAME); no password is rendered.
*/}}
{{- define "alethia.databaseUrl" -}}
{{- printf "postgres://%s:$(ALETHIA_DB_PASSWORD)@%s:%d/%s" .Values.postgres.user (include "alethia.pgHost" .) (int .Values.postgres.port) .Values.postgres.database -}}
{{- end -}}
{{- define "alethia.appDatabaseUrl" -}}
{{- printf "postgres://alethia_app:$(ALETHIA_APP_DB_PASSWORD)@%s:%d/%s" (include "alethia.pgHost" .) (int .Values.postgres.port) .Values.postgres.database -}}
{{- end -}}

{{/* Object-store endpoint: the bundled SeaweedFS, or objectStore.endpoint. */}}
{{- define "alethia.storageEndpoint" -}}
{{- if .Values.objectStore.enabled -}}
{{- printf "http://%s-seaweedfs:8333" (include "alethia.fullname" .) -}}
{{- else -}}
{{- required "objectStore.endpoint is required when objectStore.enabled=false" .Values.objectStore.endpoint -}}
{{- end -}}
{{- end -}}

{{/* The console's in-cluster origin (the runner talks to it directly). */}}
{{- define "alethia.consoleOrigin" -}}
{{- printf "http://%s-console:3000" (include "alethia.fullname" .) -}}
{{- end -}}

{{/*
The tag an image with no tag of its own runs: image.tag, else the chart's appVersion (the platform
release in deploy/releases.json). `latest` is refused so an instance always runs a release someone chose.
*/}}
{{- define "alethia.tag" -}}
{{- $t := .Values.image.tag | default .Chart.AppVersion | toString -}}
{{- if eq $t "latest" -}}
{{- fail "image.tag must name a release, not latest (leave it empty for the chart's appVersion)" -}}
{{- end -}}
{{- $t -}}
{{- end -}}

{{/*
THE image reference: the only place the chart writes one (deploy/helm/check.sh fails on any other).
Call with (dict "ctx" . "name" "<key of images>"). registry/repository@digest when a digest is set,
else registry/repository:tag, an empty tag falling back to alethia.tag.
*/}}
{{- define "alethia.image" -}}
{{- $img := index .ctx.Values.images .name -}}
{{- if not $img -}}
{{- fail (printf "images.%s is not declared in values" .name) -}}
{{- end -}}
{{- if $img.digest -}}
{{- printf "%s/%s@%s" $img.registry $img.repository $img.digest -}}
{{- else -}}
{{- $t := $img.tag | default (include "alethia.tag" .ctx) | toString -}}
{{- if eq $t "latest" -}}
{{- fail (printf "images.%s.tag must name a release, not latest" .name) -}}
{{- end -}}
{{- printf "%s/%s:%s" $img.registry $img.repository $t -}}
{{- end -}}
{{- end -}}

{{/* The console image for the chosen edition. */}}
{{- define "alethia.consoleImageName" -}}
{{- if eq .Values.edition "community" -}}consoleCommunity
{{- else if eq .Values.edition "enterprise" -}}console
{{- else -}}{{- fail (printf "edition must be community or enterprise (got %q)" .Values.edition) -}}
{{- end -}}
{{- end -}}

{{/* Pod-level scheduling and pull settings shared by every workload. */}}
{{- define "alethia.podCommon" -}}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* The migrate Job's name: one per release revision, so an upgrade runs a fresh one. */}}
{{- define "alethia.migrateJob" -}}
{{- printf "%s-migrate-%d" (include "alethia.fullname" .) (int .Release.Revision) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Init container, in the console-migrate image, that waits for a TCP port.
Call with (dict "ctx" . "name" n "host" h "port" p).
*/}}
{{- define "alethia.waitForTcp" -}}
- name: {{ .name }}
  image: {{ include "alethia.image" (dict "ctx" .ctx "name" "migrate") | quote }}
  imagePullPolicy: {{ .ctx.Values.image.pullPolicy }}
  {{- include "alethia.containerSecurity" (dict "ctx" .ctx "as" "migrate") | nindent 2 }}
  command:
    - sh
    - -c
    - until nc -z -w 2 {{ .host }} {{ .port }}; do echo "waiting for {{ .host }}:{{ .port }}"; sleep 2; done
  resources:
    {{- toYaml .ctx.Values.initResources | nindent 4 }}
{{- end -}}

{{/*
Init container that waits for a Job of this release to complete, as the kubectl image's user. Its
ServiceAccount token is mounted into this container only (alethia.apiTokenVolume), so the pod's main
container has none. Call with (dict "ctx" . "name" n "job" jobName).
*/}}
{{- define "alethia.waitForJob" -}}
- name: {{ .name }}
  image: {{ include "alethia.image" (dict "ctx" .ctx "name" "kubectl") | quote }}
  imagePullPolicy: {{ .ctx.Values.image.pullPolicy }}
  {{- include "alethia.containerSecurity" (dict "ctx" .ctx "as" "kubectl") | nindent 2 }}
  args:
    - wait
    - --for=condition=complete
    - --timeout=15m
    - job/{{ .job }}
  env:
    - name: HOME
      value: /tmp
  volumeMounts:
    - name: api-token
      mountPath: /var/run/secrets/kubernetes.io/serviceaccount
      readOnly: true
    - name: tmp
      mountPath: /tmp
  resources:
    {{- toYaml .ctx.Values.initResources | nindent 4 }}
{{- end -}}

{{/*
The volumes alethia.waitForJob mounts: the ServiceAccount token, CA and namespace, as the kubelet
would automount them, but only where a container names them. Pods that use it set
automountServiceAccountToken: false.
*/}}
{{- define "alethia.apiTokenVolume" -}}
- name: api-token
  projected:
    defaultMode: 0444
    sources:
      - serviceAccountToken:
          path: token
          expirationSeconds: 3607
      - configMap:
          name: kube-root-ca.crt
          items:
            - key: ca.crt
              path: ca.crt
      - downwardAPI:
          items:
            - path: namespace
              fieldRef:
                fieldPath: metadata.namespace
- name: tmp
  emptyDir: {}
{{- end -}}

{{/*
Pod template metadata: the component's selector labels, then podLabels and podAnnotations. Every pod
template renders its metadata through this (deploy/helm/check.sh checks every one carries podLabels).
Call with (dict "ctx" . "component" "console").
*/}}
{{- define "alethia.podMetadata" -}}
labels:
  {{- include "alethia.selectorLabels" (dict "ctx" .ctx "component" .component) | nindent 2 }}
  {{- with .ctx.Values.podLabels }}
  {{- toYaml . | nindent 2 }}
  {{- end }}
{{- with .ctx.Values.podAnnotations }}
annotations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/*
The pod-level securityContext at the restricted Pod Security Standard, as securityContext.<as>.
Call with (dict "ctx" . "as" "console").
*/}}
{{- define "alethia.podSecurity" -}}
{{- $s := index .ctx.Values.securityContext .as -}}
securityContext:
  runAsNonRoot: true
  runAsUser: {{ $s.runAsUser }}
  runAsGroup: {{ $s.runAsGroup }}
  {{- with $s.fsGroup }}
  fsGroup: {{ . }}
  {{- end }}
  seccompProfile:
    type: RuntimeDefault
{{- end -}}

{{/*
The container-level securityContext at the restricted Pod Security Standard. Every container renders
it; "as" names the securityContext.<as> user, for a container whose image differs from its pod's.
Call with (dict "ctx" . "as" "kubectl").
*/}}
{{- define "alethia.containerSecurity" -}}
{{- $s := index .ctx.Values.securityContext .as -}}
securityContext:
  runAsNonRoot: true
  runAsUser: {{ $s.runAsUser }}
  runAsGroup: {{ $s.runAsGroup }}
  allowPrivilegeEscalation: false
  capabilities:
    drop: ["ALL"]
  seccompProfile:
    type: RuntimeDefault
{{- end -}}

{{/*
A component's own ServiceAccount, with no token automounted: a pod that calls the API mounts one
explicitly (alethia.apiTokenVolume), or sets automountServiceAccountToken on the pod.
Call with (dict "ctx" . "component" "docs").
*/}}
{{- define "alethia.serviceAccount" -}}
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ include "alethia.fullname" .ctx }}-{{ .component }}
  labels:
    {{- include "alethia.labels" .ctx | nindent 4 }}
    app.kubernetes.io/component: {{ .component }}
automountServiceAccountToken: false
{{- end -}}

{{/* The secrets Job's name: one per release revision, so an upgrade tops the Secret up again. */}}
{{- define "alethia.secretsJob" -}}
{{- printf "%s-secrets-%d" (include "alethia.fullname" .) (int .Release.Revision) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
