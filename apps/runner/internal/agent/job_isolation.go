// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import "github.com/alethialabs-io/alethialabs/packages/core/types"

// jobIsolation records, for every job type, where its work runs on a hosted runner.
//
// A job type is "sandboxed" when its handler hands the work that touches tenant input to the
// sandbox seam (w.sandbox.Run): on a hosted runner that is a job container with an allowlisted
// environment. A job type runs "in process" only when its handler executes nothing a tenant
// supplied — no OpenTofu over a tenant's module or a tenant's variables, no tenant chart, no
// repository content — and the reason says what it does instead.
//
// job_isolation_test.go holds this table to the code in both directions: every job type the
// runner dispatches has an entry; a sandboxed handler reaches w.sandbox.Run; an in-process handler
// reaches none of the entry points that run OpenTofu, Helm or a repository scan, and starts kubectl
// only through kubectlCommand, whose environment is scrubbed.
var jobIsolation = map[types.JobType]jobIsolationEntry{
	types.JobTypePlan:          sandboxedJob,
	types.JobTypeDeploy:        sandboxedJob,
	types.JobTypeDestroy:       sandboxedJob,
	types.JobTypeDeployRunner:  sandboxedJob,
	types.JobTypeUpdateRunner:  sandboxedJob,
	types.JobTypeDestroyRunner: sandboxedJob,
	types.JobTypeAnalyzeRepo:   sandboxedJob,
	types.JobTypeDetectDrift:   sandboxedJob,
	types.JobTypeChartScan:     sandboxedJob,
	types.JobTypeIacScan:       sandboxedJob,
	types.JobTypeStateSurgery:  sandboxedJob,

	types.JobTypeAudit: inProcessJob("evaluates a submitted plan JSON or set of manifests with the Go " +
		"verify engine and posts the report; it starts no process and runs nothing from the input"),
	types.JobTypeDesignFile: inProcessJob("renders or plans an alethia.yaml from reads frozen into the " +
		"job's snapshot, in Go; it reaches no cloud, starts no process and runs nothing from the file"),
	types.JobTypeProbeCluster: inProcessJob("reads the environment's outputs from the state proxy " +
		"(an OpenTofu `output` over a stub configuration with no providers) and dials the cluster's API " +
		"endpoint through the SSRF guard; no tenant module, provider or chart runs"),
	types.JobTypeMintKubeconfig: inProcessJob("mints a short-lived cluster credential with cloud and " +
		"Kubernetes API clients and seals it to the requester's key; the plaintext must stay in this " +
		"process to be sealed, and nothing from the tenant runs"),
	types.JobTypeBuild: inProcessJob("the image build itself runs as a kaniko Job in the tenant's own " +
		"cluster; the runner reads outputs from the state proxy, pins the commit with an in-process " +
		"clone it does not execute, and drives the Job with kubectl started through kubectlCommand"),
}

// jobIsolationEntry is one row of jobIsolation.
type jobIsolationEntry struct {
	// Sandboxed is true when the handler runs its tenant-facing work through w.sandbox.Run.
	Sandboxed bool
	// InProcessReason says why a handler that is not sandboxed runs nothing a tenant supplied.
	InProcessReason string
}

// sandboxedJob is the jobIsolation entry of a job type whose work runs through the sandbox seam.
var sandboxedJob = jobIsolationEntry{Sandboxed: true}

// inProcessJob is the jobIsolation entry of a job type whose handler runs in the runner process.
func inProcessJob(reason string) jobIsolationEntry {
	return jobIsolationEntry{InProcessReason: reason}
}
