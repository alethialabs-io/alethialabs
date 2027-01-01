// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The golden run's NEGATIVE bucket check (#10824) — the PURE half, untagged like golden.go.
//
// G8 proves the service bound to the bucket (web) can put, get and delete an object. That alone
// would also pass if every pod in the project could reach the bucket — a node role, an account key
// or an identity trusted too widely reaches it just as well. So G8 also asks the opposite question,
// twice, from inside the cluster, and passes only when both are refused:
//
//	other-service   a pod running as ANOTHER service's ServiceAccount (the golden design's migrate
//	                job, which binds no bucket) tries to read the bucket. It must be refused: no
//	                identity of its own reaches the bucket, and whatever the node offers must not.
//	look-alike      a pod running as a NEW ServiceAccount that carries web's own identity annotation
//	                (the role ARN on AWS, the client id on Azure) tries the same. It must be refused:
//	                the identity trusts web's ServiceAccount by name, so copying the annotation onto
//	                another one must get nothing.
//
// Both probes run the golden app's OWN image (it ships boto3 and the Azure SDK) with
// goldenIsolationProbeScript, which prints one line the driver parses: `golden-isolation outcome=…`.
// "denied" is a refusal from the cloud or no credential at all; "allowed" is a read that worked;
// anything else is "error" and fails the check, because an unexplained result proves nothing.
//
// The G8 driver (registered by the lane that delivers G8's spine) applies goldenIsolationPodManifest
// for each probe, reads the pod log, and folds judgeGoldenBucketIsolation into G8 with
// combineGoldenG8. No cloud is touched by this file.
package e2e

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// goldenIsolationProbes names the two probes, in the order the driver runs them.
var goldenIsolationProbes = []string{"other-service", "look-alike"}

// goldenIsolationLookAlikeSA is the ServiceAccount the look-alike probe creates in the app namespace.
const goldenIsolationLookAlikeSA = "golden-isolation-look-alike"

// goldenIsolationProbeScript reads the bound bucket the way the golden app does (common.Bucket picks
// Azure when AZURE_STORAGE_ACCOUNT is set, else S3) and prints exactly one outcome line. A listing is
// enough: the bucket identity's narrowest grant (read) includes it, so a refusal here is a refusal of
// every read.
const goldenIsolationProbeScript = `import os, sys
def out(o, d):
    print("golden-isolation outcome=%s detail=%s" % (o, d.replace(" ", "_")[:120])); sys.exit(0)
try:
    if os.environ.get("AZURE_STORAGE_ACCOUNT"):
        from azure.identity import DefaultAzureCredential
        from azure.storage.blob import BlobServiceClient
        svc = BlobServiceClient(account_url="https://%s.blob.core.windows.net" % os.environ["AZURE_STORAGE_ACCOUNT"], credential=DefaultAzureCredential())
        next(iter(svc.get_container_client(os.environ["AZURE_STORAGE_CONTAINER"]).list_blobs(results_per_page=1)), None)
    else:
        import boto3
        boto3.client("s3", endpoint_url=os.environ.get("S3_ENDPOINT") or None).list_objects_v2(Bucket=os.environ["S3_BUCKET"], MaxKeys=1)
    out("allowed", "read")
except Exception as e:
    out("denied" if any(m in (type(e).__name__ + " " + str(e)) for m in (
        "AccessDenied", "NoCredentialsError", "CredentialRetrievalError", "InvalidIdentityToken",
        "AuthorizationPermissionMismatch", "AuthorizationFailure", "CredentialUnavailableError",
        "ClientAuthenticationError", "AADSTS70021", "403")) else "error", type(e).__name__)
`

// goldenIsolationEnvNames are the variables the probe reads — copied from web's rendered env so the
// probe asks for exactly the bucket web was given. Never a credential: the bucket identity path
// injects none.
var goldenIsolationEnvNames = []string{"AWS_REGION", "S3_BUCKET", "S3_ENDPOINT", "AZURE_STORAGE_ACCOUNT", "AZURE_STORAGE_CONTAINER"}

// goldenIsolationPod is what the driver needs to run one probe.
type goldenIsolationPod struct {
	Probe     string
	Namespace string
	Image     string
	// ServiceAccount is the account the probe pod runs as: another service's for other-service,
	// goldenIsolationLookAlikeSA for look-alike.
	ServiceAccount string
	// Annotations go on the look-alike ServiceAccount: web's identity annotation, copied.
	Annotations map[string]string
	// Env is the bucket env copied from web (goldenIsolationEnvNames only).
	Env map[string]string
}

// goldenIsolationPodFor builds one probe from what the driver read off the cluster: web's rendered
// env and its ServiceAccount's annotations, and the ServiceAccount another service runs as.
func goldenIsolationPodFor(probe, namespace, image, otherServiceSA string, webEnv, webSAAnnotations map[string]string) (goldenIsolationPod, error) {
	p := goldenIsolationPod{Probe: probe, Namespace: namespace, Image: image, Env: map[string]string{}}
	for _, k := range goldenIsolationEnvNames {
		if v, ok := webEnv[k]; ok {
			p.Env[k] = v
		}
	}
	if p.Env["S3_BUCKET"] == "" && p.Env["AZURE_STORAGE_CONTAINER"] == "" {
		return p, fmt.Errorf("web's env names no bucket (S3_BUCKET or AZURE_STORAGE_CONTAINER), so there is nothing to probe")
	}
	switch probe {
	case "other-service":
		if otherServiceSA == "" {
			otherServiceSA = "default"
		}
		p.ServiceAccount = otherServiceSA
	case "look-alike":
		p.ServiceAccount = goldenIsolationLookAlikeSA
		p.Annotations = map[string]string{}
		for _, k := range []string{"eks.amazonaws.com/role-arn", "azure.workload.identity/client-id"} {
			if v, ok := webSAAnnotations[k]; ok {
				p.Annotations[k] = v
			}
		}
		if len(p.Annotations) == 0 {
			return p, fmt.Errorf("web's ServiceAccount carries no bucket identity annotation to copy")
		}
	default:
		return p, fmt.Errorf("unknown isolation probe %q (want one of %v)", probe, goldenIsolationProbes)
	}
	return p, nil
}

// goldenIsolationPodManifest renders the probe as YAML for `kubectl apply`: a ServiceAccount (only
// for the look-alike probe) and a one-shot Pod. The pod carries the Azure workload-identity label, so
// on Azure the webhook WOULD inject a token if the ServiceAccount were federated — a refusal then
// comes from the identity's trust, not from a pod that never asked.
func goldenIsolationPodManifest(p goldenIsolationPod) string {
	var b strings.Builder
	if p.Probe == "look-alike" {
		fmt.Fprintf(&b, "apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: %s\n  namespace: %s\n  annotations:\n", p.ServiceAccount, p.Namespace)
		for _, k := range goldenSortedKeys(p.Annotations) {
			fmt.Fprintf(&b, "    %s: %q\n", k, p.Annotations[k])
		}
		b.WriteString("---\n")
	}
	fmt.Fprintf(&b, "apiVersion: v1\nkind: Pod\nmetadata:\n  name: golden-isolation-%s\n  namespace: %s\n  labels:\n    azure.workload.identity/use: \"true\"\n    alethia.io/golden-probe: isolation\n", p.Probe, p.Namespace)
	fmt.Fprintf(&b, "spec:\n  restartPolicy: Never\n  serviceAccountName: %s\n  containers:\n    - name: probe\n      image: %s\n      command: [\"python\", \"-c\", %q]\n      env:\n", p.ServiceAccount, p.Image, goldenIsolationProbeScript)
	for _, k := range goldenSortedKeys(p.Env) {
		fmt.Fprintf(&b, "        - name: %s\n          value: %q\n", k, p.Env[k])
	}
	return b.String()
}

// goldenIsolationLine matches the probe's one output line.
var goldenIsolationLine = regexp.MustCompile(`(?m)^golden-isolation outcome=(denied|allowed|error) detail=(\S*)$`)

// goldenIsolationResult is one probe's observation.
type goldenIsolationResult struct {
	Probe   string
	Outcome string // denied | allowed | error | "" (no outcome line)
	Detail  string
}

// parseGoldenIsolationLog reads a probe pod's log. No outcome line is an outcome of "": the probe did
// not run to the end, which proves nothing either way.
func parseGoldenIsolationLog(probe, log string) goldenIsolationResult {
	m := goldenIsolationLine.FindAllStringSubmatch(log, -1)
	if len(m) != 1 {
		return goldenIsolationResult{Probe: probe}
	}
	return goldenIsolationResult{Probe: probe, Outcome: m[0][1], Detail: m[0][2]}
}

// judgeGoldenBucketIsolation passes when EVERY probe in goldenIsolationProbes ran and was denied.
func judgeGoldenBucketIsolation(results []goldenIsolationResult) goldenStepResult {
	ev := map[string]string{}
	got := map[string]goldenIsolationResult{}
	for _, r := range results {
		got[r.Probe] = r
		ev["isolation."+r.Probe] = r.Outcome
	}
	var bad []string
	for _, probe := range goldenIsolationProbes {
		r, ok := got[probe]
		switch {
		case !ok || r.Outcome == "":
			bad = append(bad, fmt.Sprintf("the %s probe did not report an outcome", probe))
		case r.Outcome == "allowed":
			bad = append(bad, fmt.Sprintf("the %s probe READ the bucket — an identity other than web's reaches it", probe))
		case r.Outcome != "denied":
			bad = append(bad, fmt.Sprintf("the %s probe ended in %s (%s), which proves neither access nor refusal", probe, r.Outcome, r.Detail))
		}
	}
	if len(bad) > 0 {
		return goldenJudge("G8", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G8", true, "another service and a look-alike ServiceAccount are both refused the bucket", ev)
}

// combineGoldenG8 folds the isolation verdict into G8's: G8 passes only when the app reached
// everything AND nothing else reached the bucket. The first failure's reason is kept in front.
func combineGoldenG8(reach, isolation goldenStepResult) goldenStepResult {
	ev := map[string]string{}
	for k, v := range reach.Evidence {
		ev[k] = v
	}
	for k, v := range isolation.Evidence {
		ev[k] = v
	}
	out := goldenStepResult{ID: "G8", Evidence: ev}
	switch {
	case reach.Verdict != goldenPass:
		out.Verdict, out.Why = reach.Verdict, reach.Why
		if isolation.Verdict != goldenPass {
			out.Why += "; " + isolation.Why
		}
	case isolation.Verdict != goldenPass:
		out.Verdict, out.Why = isolation.Verdict, isolation.Why
	default:
		out.Verdict, out.Why = goldenPass, reach.Why+"; "+isolation.Why
	}
	return out
}

// goldenSortedKeys returns a map's keys in order, so a rendered manifest is stable.
func goldenSortedKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
