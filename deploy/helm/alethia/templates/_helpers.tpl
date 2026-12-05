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

{{/* The instance Secret (operator-managed; the chart never creates one). */}}
{{- define "alethia.secretName" -}}
{{- required "secrets.existingSecret is required: the Secret holding every required entry of deploy/selfhost/secrets.manifest (see values.yaml)" .Values.secrets.existingSecret -}}
{{- end -}}

{{/*
The instance secrets this chart's services read: the `required` entries of
deploy/selfhost/secrets.manifest whose consumers include postgres, migrate, app, runner or seaweedfs.
OPENFGA_DB_PASSWORD is the one required entry left out: the chart runs no OpenFGA.
deploy/helm/check.sh holds this list equal to the manifest.
*/}}
{{- define "alethia.instanceSecrets" -}}
BETTER_AUTH_SECRET CLI_JWT_SECRET ALETHIA_DB_PASSWORD ALETHIA_APP_DB_PASSWORD ALETHIA_CRED_ENCRYPTION_KEY ALETHIA_STORAGE_ACCESS_KEY_ID ALETHIA_STORAGE_SECRET_ACCESS_KEY ALETHIA_SNAPSHOT_HMAC_KEY ALETHIA_CRON_SECRET ALETHIA_RUNNER_BOOTSTRAP_TOKEN ALETHIA_OIDC_SIGNING_KEY ALETHIA_RECEIPT_SIGNING_KEY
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
The one tag every Alethia image runs: image.tag, else the chart's appVersion (the platform release in
deploy/releases.json). `latest` is refused so an instance always runs a release someone chose.
*/}}
{{- define "alethia.tag" -}}
{{- $t := .Values.image.tag | default .Chart.AppVersion | toString -}}
{{- if eq $t "latest" -}}
{{- fail "image.tag must name a release, not latest (leave it empty for the chart's appVersion)" -}}
{{- end -}}
{{- $t -}}
{{- end -}}

{{/* An Alethia image reference. Call with (dict "ctx" . "name" "runner"). */}}
{{- define "alethia.image" -}}
{{- printf "%s/%s:%s" .ctx.Values.image.registry .name (include "alethia.tag" .ctx) -}}
{{- end -}}

{{/* The console image for the chosen edition. */}}
{{- define "alethia.consoleImageName" -}}
{{- if eq .Values.edition "community" -}}console-community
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

{{/* Busybox init container that waits for a TCP port. Call with (dict "ctx" . "name" n "host" h "port" p). */}}
{{- define "alethia.waitForTcp" -}}
- name: {{ .name }}
  image: {{ .ctx.Values.busyboxImage | quote }}
  command:
    - sh
    - -c
    - until nc -z -w 2 {{ .host }} {{ .port }}; do echo "waiting for {{ .host }}:{{ .port }}"; sleep 2; done
{{- end -}}
