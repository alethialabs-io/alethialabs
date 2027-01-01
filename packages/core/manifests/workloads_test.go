// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
	"gopkg.in/yaml.v3"
)

// wlIntp returns a pointer to n.
func wlIntp(n int) *int { return &n }

// docsOf splits a rendered file into its YAML documents, parsed, and fails the test on any that does
// not parse.
func docsOf(t *testing.T, rendered string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, part := range strings.Split(rendered, "\n---\n") {
		var m map[string]any
		if err := yaml.Unmarshal([]byte(part), &m); err != nil {
			t.Fatalf("rendered document does not parse: %v\n%s", err, part)
		}
		out = append(out, m)
	}
	return out
}

// kindsOf lists the kinds of a rendered file's documents, in order.
func kindsOf(t *testing.T, rendered string) []string {
	t.Helper()
	var out []string
	for _, d := range docsOf(t, rendered) {
		k, _ := d["kind"].(string)
		out = append(out, k)
	}
	return out
}

// goldenAppServices is the golden app (test/e2e/fixtures/golden-app/expected-design.json) as a
// design holds it once the #10681 fields are stored: `web` a deployment on 8080 with split probes and
// the default disruption budget, `migrate` a job, `heartbeat` a cron job every minute (compose.yaml:
// "a cron job in the deployed design (every minute)"). migrate and heartbeat read Postgres.
func goldenAppServices() []types.ProjectServiceConfig {
	image := "123456789012.dkr.ecr.eu-central-1.amazonaws.com/golden@sha256:" + strings.Repeat("0", 64)
	pg := []types.ServiceBinding{{
		Target: types.ServiceBindingTarget{Kind: "database", Name: "golden-db"},
		Inject: []types.ServiceBindingInjection{
			{Env: "PGHOST", From: "endpoint"}, {Env: "PGUSER", From: "username"}, {Env: "PGPASSWORD", From: "password"},
		},
	}}
	return []types.ProjectServiceConfig{
		{
			Name: "web", Type: "deployment", ResolvedImage: image, Replicas: 2,
			Source:         types.ProjectServiceSource{Kind: "repo", RepoURL: "https://github.com/alethialabs-io/golden-app"},
			Ports:          []types.ServicePort{{Name: "http", ContainerPort: 8080}},
			Probe:          &types.ServiceProbe{Type: "http", Path: "/healthz", Port: 8080},
			ReadinessProbe: &types.ServiceProbe{Type: "http", Path: "/healthz", Port: 8080, PeriodSeconds: wlIntp(10), FailureThreshold: wlIntp(3)},
			LivenessProbe:  &types.ServiceProbe{Type: "tcp", Port: 8080, InitialDelaySeconds: wlIntp(10), PeriodSeconds: wlIntp(20)},
			Bindings:       pg,
		},
		{
			Name: "migrate", Type: "job", ResolvedImage: image,
			Source:   types.ProjectServiceSource{Kind: "repo", RepoURL: "https://github.com/alethialabs-io/golden-app"},
			Bindings: pg,
		},
		{
			Name: "heartbeat", Type: "cronjob", ResolvedImage: image, Schedule: "* * * * *",
			Source:   types.ProjectServiceSource{Kind: "repo", RepoURL: "https://github.com/alethialabs-io/golden-app"},
			Bindings: pg,
		},
	}
}

// goldenAppOptions renders the golden app as AWS would: a domain, the ALB binding, and the RDS
// outputs its Postgres binding reads.
func goldenAppOptions() Options {
	return Options{
		Namespace: "default", Domain: "golden.example.com", Provider: providerAWS,
		Databases: []types.ProjectDatabaseConfig{{Name: "golden-db", Engine: "postgres"}},
		Outputs: map[string]string{
			"rds_cluster_endpoint":               "golden.cluster.rds.amazonaws.com",
			"rds_master_credentials_secret_name": "alethia/golden",
			"acm_certificate_arn":                "arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000000",
		},
	}
}

// TestGoldenAppWorkloads pins the exact YAML the golden app's three services render to (the files
// the R-GOLDEN run's G7/G9 apply), and checks the properties GP-D1-04 asks for on them. Regenerate
// with -update-render-snapshot.
func TestGoldenAppWorkloads(t *testing.T) {
	apps, skipped, _ := FromServices(goldenAppServices(), goldenAppOptions())
	if len(skipped) != 0 {
		t.Fatalf("nothing of the golden app may be skipped: %v", skipped)
	}
	files, err := GenerateManifests(apps)
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, n := range []string{"web.yaml", "migrate.yaml", "heartbeat.yaml"} {
		b.WriteString("--- file " + n + "\n" + files[n] + "\n")
	}
	path := filepath.Join("testdata", "golden_app_workloads.golden")
	if *updateRenderSnapshot {
		if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
			t.Fatal(err)
		}
	} else if want, err := os.ReadFile(path); err != nil || string(want) != b.String() {
		t.Fatalf("golden app workloads drifted from %s (regenerate with -update-render-snapshot): %v", path, err)
	}

	if got := strings.Join(kindsOf(t, files["web.yaml"]), ","); got != "Deployment,Service,Ingress,PodDisruptionBudget" {
		t.Errorf("web renders %s", got)
	}
	web := files["web.yaml"]
	for _, want := range []string{"containerPort: 8080", "readinessProbe:\n            httpGet:", "livenessProbe:\n            tcpSocket:", "maxUnavailable: 1"} {
		if !strings.Contains(web, want) {
			t.Errorf("web lacks %q", want)
		}
	}
	if got := strings.Join(kindsOf(t, files["migrate.yaml"]), ","); got != "Job" {
		t.Errorf("migrate renders %s", got)
	}
	if got := strings.Join(kindsOf(t, files["heartbeat.yaml"]), ","); got != "CronJob" {
		t.Errorf("heartbeat renders %s", got)
	}

	// The elench verify gate passes them with no finding, the job kinds included.
	var all strings.Builder
	for _, f := range files {
		all.WriteString(f + "\n---\n")
	}
	rep, err := verify.EvaluateManifests([]byte(all.String()))
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range rep.Controls {
		for _, f := range c.Findings {
			t.Errorf("verify finding [%s]: %s — %s", c.ID, f.Address, f.Message)
		}
	}
}

// TestJobPodShape pins what makes a failing job observable and a keyless job finish: restartPolicy
// Never, the log-tail termination message, the backoff limit, Argo CD's replace-on-change, native
// sidecars, and no probe even when the legacy one is set.
func TestJobPodShape(t *testing.T) {
	out, err := RenderApp(App{
		Name: "migrate", Kind: types.ServiceWorkloadTypeJob, Image: "ghcr.io/acme/m:1", Retries: wlIntp(2),
		Probe:    &types.ServiceProbe{Type: "http", Path: "/healthz"},
		Sidecars: []Sidecar{{Name: "db-authproxy", Image: "ghcr.io/alethialabs-io/runner:1", Ports: []int{5432}, RunAsUser: RunnerImageUID}},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"restartPolicy: Never", "terminationMessagePolicy: FallbackToLogsOnError", "backoffLimit: 2",
		"argocd.argoproj.io/sync-options: Replace=true,Force=true",
		"initContainers:\n        - name: db-authproxy\n          image: \"ghcr.io/alethialabs-io/runner:1\"\n          restartPolicy: Always",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("job lacks %q:\n%s", want, out)
		}
	}
	for _, not := range []string{"readinessProbe", "livenessProbe", "ttlSecondsAfterFinished", "kind: Service", "kind: PodDisruptionBudget", "containerPort: 8080"} {
		if strings.Contains(out, not) {
			t.Errorf("job renders %q:\n%s", not, out)
		}
	}
	doc := docsOf(t, out)[0]
	spec := doc["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
	if n := len(spec["containers"].([]any)); n != 1 {
		t.Errorf("job pod has %d containers; the sidecar belongs in initContainers", n)
	}
}

// TestCronJobShape pins the cron job's stated defaults: the schedule quoted and read in UTC, no
// overlapping runs, a 5-minute start deadline, three runs of history each way.
func TestCronJobShape(t *testing.T) {
	out, err := RenderApp(App{Name: "heartbeat", Kind: types.ServiceWorkloadTypeCronjob, Image: "ghcr.io/acme/h:1", Schedule: "@hourly"})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`schedule: "@hourly"`, "timeZone: Etc/UTC", "concurrencyPolicy: Forbid", "startingDeadlineSeconds: 300",
		"successfulJobsHistoryLimit: 3", "failedJobsHistoryLimit: 3", "backoffLimit: 6", "restartPolicy: Never",
		"terminationMessagePolicy: FallbackToLogsOnError",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("cron job lacks %q:\n%s", want, out)
		}
	}
	docsOf(t, out)
}

// TestDeploymentFields covers the deployment side: every port, the Service naming them, split probes
// falling back one by one to the legacy probe, the budget, and the autoscaler taking replicas over.
func TestDeploymentFields(t *testing.T) {
	legacy := &types.ServiceProbe{Type: "tcp"}
	out, err := RenderApp(App{
		Name: "api", Image: "ghcr.io/acme/a:1", Replicas: 3,
		Ports:            []types.ServicePort{{ContainerPort: 8080}, {Name: "metrics", ContainerPort: 9090}},
		Probe:            legacy,
		ReadinessProbe:   &types.ServiceProbe{Type: "http", Path: "/ready"},
		DisruptionBudget: &types.ServiceDisruptionBudget{MaxUnavailable: 1},
		Autoscale:        &types.ServiceAutoscale{MinReplicas: 2, MaxReplicas: 5, CPUTargetPercent: 60},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(kindsOf(t, out), ","); got != "Deployment,Service,PodDisruptionBudget,HorizontalPodAutoscaler" {
		t.Errorf("kinds %s", got)
	}
	for _, want := range []string{
		"readinessProbe:\n            httpGet:\n              path: /ready\n              port: 8080",
		"livenessProbe:\n            tcpSocket:\n              port: 8080",
		"- port: 80\n      targetPort: 8080\n      protocol: TCP\n      name: tcp-8080",
		"- port: 9090\n      targetPort: 9090\n      protocol: TCP\n      name: metrics",
		"averageUtilization: 60",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "replicas: 3") {
		t.Error("an autoscaled Deployment still pins replicas; Argo CD would fight the autoscaler")
	}
	if legacy.Port != 0 {
		t.Error("normalize wrote through the caller's probe")
	}
}

// TestFromServicesWorkloadDefaults: a deployment that names no budget gets the contract's default;
// a job or cron job never gets a budget or an autoscaler, whatever the design says; the design's
// fields reach the App.
func TestFromServicesWorkloadDefaults(t *testing.T) {
	img := types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/x:1"}
	apps, skipped, _ := FromServices([]types.ProjectServiceConfig{
		{Name: "web", Source: img},
		{Name: "once", Type: "job", Source: img, DisruptionBudget: &types.ServiceDisruptionBudget{MaxUnavailable: 1}, Autoscale: &types.ServiceAutoscale{MinReplicas: 1, MaxReplicas: 2, CPUTargetPercent: 50}},
		{Name: "tick", Type: "cronjob", Source: img, Schedule: "@daily", Retries: wlIntp(1)},
	}, Options{})
	if len(skipped) != 0 {
		t.Fatalf("skipped %v", skipped)
	}
	if b := apps[0].DisruptionBudget; b == nil || b.MaxUnavailable != types.DefaultServiceMaxUnavailable {
		t.Errorf("web budget %+v, want the contract default", b)
	}
	if apps[1].DisruptionBudget != nil || apps[1].Autoscale != nil {
		t.Error("a job carries a budget or an autoscaler")
	}
	if apps[2].Schedule != "@daily" || apps[2].Retries == nil || *apps[2].Retries != 1 || apps[2].Kind != types.ServiceWorkloadTypeCronjob {
		t.Errorf("cron job fields lost: %+v", apps[2])
	}
}

// TestFromServicesSkipsWhatCannotRender: each case the renderer refuses is reported, with a reason,
// instead of rendering something that does not mean what the design says.
func TestFromServicesSkipsWhatCannotRender(t *testing.T) {
	img := types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/x:1"}
	cases := map[string]types.ProjectServiceConfig{
		"a cron job needs a schedule":    {Name: "a", Type: "cronjob", Source: img},
		"not five cron fields":           {Name: "b", Type: "cronjob", Source: img, Schedule: "often"},
		"at most 52 characters":          {Name: strings.Repeat("c", 60), Type: "cronjob", Source: img, Schedule: "@daily"},
		types.DisruptionBudgetZeroReason: {Name: "d", Source: img, DisruptionBudget: &types.ServiceDisruptionBudget{}},
		"cannot hold":                    {Name: "e", Source: img, Autoscale: &types.ServiceAutoscale{MinReplicas: 3, MaxReplicas: 1, CPUTargetPercent: 50}},
		"has no manifest template yet":   {Name: "f", Type: "statefulset", Source: img},
		"cannot be negative":             {Name: "g", Type: "job", Source: img, Retries: wlIntp(-1)},
	}
	for want, svc := range cases {
		apps, skipped, _ := FromServices([]types.ProjectServiceConfig{svc}, Options{})
		if len(apps) != 0 || len(skipped) != 1 || !strings.Contains(skipped[0], want) {
			t.Errorf("%q: apps %d, skipped %v", want, len(apps), skipped)
		}
	}
}

// TestRenderAppRefusesBadShapes is the belt for a caller that builds an App itself.
func TestRenderAppRefusesBadShapes(t *testing.T) {
	for name, a := range map[string]App{
		"cron job without schedule": {Name: "x", Kind: types.ServiceWorkloadTypeCronjob},
		"statefulset":               {Name: "x", Kind: types.ServiceWorkloadTypeStatefulset},
		"budget of 0":               {Name: "x", DisruptionBudget: &types.ServiceDisruptionBudget{}},
		"autoscale upside down":     {Name: "x", Autoscale: &types.ServiceAutoscale{MinReplicas: 2, MaxReplicas: 1, CPUTargetPercent: 50}},
		"probe path breaking YAML":  {Name: "x", Probe: &types.ServiceProbe{Type: "http", Path: "/a\nhost: evil"}},
		"split probe path with #":   {Name: "x", ReadinessProbe: &types.ServiceProbe{Type: "http", Path: "/ #x"}},
	} {
		a.Image = "ghcr.io/acme/x:1"
		if _, err := RenderApp(a); err == nil {
			t.Errorf("%s: rendered", name)
		}
	}
}

// TestPortNamesThatAreNotKubernetesNames: a name the API server would refuse is dropped from the
// manifest and reported, never written.
func TestPortNamesThatAreNotKubernetesNames(t *testing.T) {
	apps, skipped, _ := FromServices([]types.ProjectServiceConfig{{
		Name: "web", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/x:1"},
		Ports: []types.ServicePort{{Name: "HTTP Main", ContainerPort: 8080}},
	}}, Options{})
	if len(apps) != 1 || len(skipped) != 1 || !strings.Contains(skipped[0], `"HTTP Main"`) {
		t.Fatalf("apps %d skipped %v", len(apps), skipped)
	}
	out, err := RenderApp(apps[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, "HTTP Main") {
		t.Error("an invalid port name reached the manifest")
	}
}

// TestWorkloadEdges covers the remaining branches: the exported checks, a job that declares ports, a
// port list the renderer must thin out, a value outside the enum, and the template's own failure.
func TestWorkloadEdges(t *testing.T) {
	if !IsValidProbePath("/healthz?deep=1") || IsValidProbePath("healthz") || IsValidProbePath("/a b") {
		t.Error("IsValidProbePath")
	}
	if RenderedName("Web_App") != "web-app" || RenderedName("!!!") != "app" {
		t.Errorf("RenderedName: %q %q", RenderedName("Web_App"), RenderedName("!!!"))
	}

	// A job that declares ports renders them; duplicates, out-of-range numbers and a taken Service
	// port are thinned out rather than written twice.
	job, err := RenderApp(App{Name: "j", Kind: types.ServiceWorkloadTypeJob, Image: "ghcr.io/acme/j:1", Ports: []types.ServicePort{{ContainerPort: 9000}}})
	if err != nil || !strings.Contains(job, "containerPort: 9000") {
		t.Errorf("job ports: %v\n%s", err, job)
	}
	dep, err := RenderApp(App{Name: "d", Image: "ghcr.io/acme/d:1", Ports: []types.ServicePort{
		{ContainerPort: 8080}, {ContainerPort: 8080}, {ContainerPort: 70000}, {ContainerPort: 80},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(dep, "containerPort: 8080") != 1 || strings.Contains(dep, "70000") {
		t.Errorf("container ports not thinned:\n%s", dep)
	}
	if strings.Count(dep, "- port: 80\n") != 1 {
		t.Errorf("a second Service port 80 was written:\n%s", dep)
	}

	for name, a := range map[string]App{
		"long cron job name": {Name: strings.Repeat("a", 53), Kind: types.ServiceWorkloadTypeCronjob, Schedule: "@daily"},
		"negative retries":   {Name: "x", Kind: types.ServiceWorkloadTypeJob, Retries: wlIntp(-1)},
		"not a kind":         {Name: "x", Kind: "daemonset"},
	} {
		a.Image = "ghcr.io/acme/x:1"
		if _, err := RenderApp(a); err == nil {
			t.Errorf("%s: rendered", name)
		}
	}
	_, skipped, _ := FromServices([]types.ProjectServiceConfig{{Name: "x", Type: "daemonset", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/x:1"}}}, Options{})
	if len(skipped) != 1 || !strings.Contains(skipped[0], "is not a workload type") {
		t.Errorf("unknown type: %v", skipped)
	}

	// The templates' own failure is reported, not swallowed: an un-normalized App has no resources.
	if _, err := renderWorkload(App{Name: "x", Image: "ghcr.io/acme/x:1"}); err == nil {
		t.Error("renderWorkload rendered an App with nil resources")
	}
}
