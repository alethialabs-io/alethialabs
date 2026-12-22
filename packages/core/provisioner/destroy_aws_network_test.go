// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// stubAWSNetwork replaces the AWS calls for one test.
func stubAWSNetwork(t *testing.T, elb func() ([]string, error), reap func() ([]string, error)) *[]string {
	t.Helper()
	calls := &[]string{}
	pe, pr, pw, pp := awsLoadBalancerInterfaces, awsReapCNIInterfaces, elbInterfaceWait, awsInterfacePoll
	awsLoadBalancerInterfaces = func(_ context.Context, region, vpc string) ([]string, error) {
		*calls = append(*calls, "elb "+region+" "+vpc)
		return elb()
	}
	awsReapCNIInterfaces = func(_ context.Context, region, vpc, cluster string) ([]string, error) {
		*calls = append(*calls, "reap "+region+" "+vpc+" "+cluster)
		return reap()
	}
	elbInterfaceWait, awsInterfacePoll = 30*time.Millisecond, time.Millisecond
	t.Cleanup(func() {
		awsLoadBalancerInterfaces, awsReapCNIInterfaces, elbInterfaceWait, awsInterfacePoll = pe, pr, pw, pp
	})
	return calls
}

// TestAWSNetworkScopeFromOutputs pins where the scope comes from, and that only aws has one.
func TestAWSNetworkScopeFromOutputs(t *testing.T) {
	outputs := map[string]interface{}{
		"vpc_id":           map[string]interface{}{"value": "vpc-1"},
		"eks_cluster_name": map[string]interface{}{"value": "env-a"},
	}
	got := awsNetworkScopeFromOutputs("aws", "us-east-1", outputs)
	if got != (awsNetworkScope{Region: "us-east-1", VPCID: "vpc-1", ClusterName: "env-a"}) {
		t.Errorf("scope = %+v", got)
	}
	if got := awsNetworkScopeFromOutputs("azure", "westeurope", outputs); got != (awsNetworkScope{}) {
		t.Errorf("a non-aws provider must have no scope, got %+v", got)
	}
	if got := awsNetworkScopeFromOutputs("aws", "us-east-1", map[string]interface{}{"vpc_id": "vpc-bare"}); got.VPCID != "vpc-bare" {
		t.Errorf("a bare string output: got %+v", got)
	}
}

// TestPrepareAWSNetworkForDestroy pins the order (load balancers' interfaces first, then the CNI's)
// and that it never blocks: a held interface is logged after the bounded wait.
func TestPrepareAWSNetworkForDestroy(t *testing.T) {
	n := 0
	calls := stubAWSNetwork(t, func() ([]string, error) {
		n++
		if n < 3 {
			return []string{"eni-elb"}, nil
		}
		return nil, nil
	}, func() ([]string, error) { return []string{"eni-cni"}, nil })
	var buf bytes.Buffer
	prepareAWSNetworkForDestroy(context.Background(), &buf, awsNetworkScope{Region: "r", VPCID: "vpc-1", ClusterName: "env-a"})
	if len(*calls) != 4 || !strings.HasPrefix((*calls)[3], "reap r vpc-1 env-a") {
		t.Fatalf("calls = %q, want three ELB lists and then the reap", *calls)
	}
	if !strings.Contains(buf.String(), "eni-cni") {
		t.Errorf("the reaped interface must be logged:\n%s", buf.String())
	}

	stubAWSNetwork(t, func() ([]string, error) { return []string{"eni-held"}, nil }, func() ([]string, error) { return nil, errors.New("denied") })
	buf.Reset()
	prepareAWSNetworkForDestroy(context.Background(), &buf, awsNetworkScope{Region: "r", VPCID: "vpc-1", ClusterName: "env-a"})
	if !strings.Contains(buf.String(), "eni-held") || !strings.Contains(buf.String(), "denied") {
		t.Errorf("a held interface and a failed reap must both be logged:\n%s", buf.String())
	}

	calls = stubAWSNetwork(t, func() ([]string, error) { return nil, nil }, func() ([]string, error) { return nil, nil })
	prepareAWSNetworkForDestroy(context.Background(), &buf, awsNetworkScope{})
	if len(*calls) != 0 {
		t.Errorf("no VPC: no AWS call may be made, got %q", *calls)
	}
}

// TestRetryDestroyAfterCNIReap pins when the destroy runs again: only after a failure, and only when
// the reap deleted something.
func TestRetryDestroyAfterCNIReap(t *testing.T) {
	scope := awsNetworkScope{Region: "r", VPCID: "vpc-1", ClusterName: "env-a"}
	failed := errors.New("DependencyViolation")
	for name, tc := range map[string]struct {
		destroyErr error
		reaped     []string
		scope      awsNetworkScope
		wantRetry  bool
		wantErr    error
	}{
		"destroy succeeded":   {nil, []string{"eni-1"}, scope, false, nil},
		"nothing to reap":     {failed, nil, scope, false, failed},
		"reaped, retried":     {failed, []string{"eni-1"}, scope, true, nil},
		"no cluster to scope": {failed, []string{"eni-1"}, awsNetworkScope{Region: "r", VPCID: "vpc-1"}, false, failed},
		"not an aws teardown": {failed, []string{"eni-1"}, awsNetworkScope{}, false, failed},
	} {
		reaped := tc.reaped
		stubAWSNetwork(t, func() ([]string, error) { return nil, nil }, func() ([]string, error) { return reaped, nil })
		retried := false
		var buf bytes.Buffer
		err := retryDestroyAfterCNIReap(context.Background(), &buf, tc.scope, tc.destroyErr, func() error { retried = true; return nil })
		if retried != tc.wantRetry || !errors.Is(err, tc.wantErr) && err != tc.wantErr {
			t.Errorf("%s: retried=%v err=%v; want retried=%v err=%v\n%s", name, retried, err, tc.wantRetry, tc.wantErr, buf.String())
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := retryDestroyAfterCNIReap(ctx, &bytes.Buffer{}, scope, failed, func() error { return nil }); err != failed {
		t.Errorf("a cancelled teardown must not retry, got %v", err)
	}
}
