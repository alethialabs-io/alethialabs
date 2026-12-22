// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package aws

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/ec2"
	ec2types "github.com/aws/aws-sdk-go-v2/service/ec2/types"
)

// fakeENIAPI answers DescribeNetworkInterfaces with fixed pages and records deletes.
type fakeENIAPI struct {
	pages     [][]ec2types.NetworkInterface
	filters   []ec2types.Filter
	deleted   []string
	failOn    string
	describeE error
}

func (f *fakeENIAPI) DescribeNetworkInterfaces(_ context.Context, in *ec2.DescribeNetworkInterfacesInput, _ ...func(*ec2.Options)) (*ec2.DescribeNetworkInterfacesOutput, error) {
	if f.describeE != nil {
		return nil, f.describeE
	}
	f.filters = in.Filters
	page := 0
	if in.NextToken != nil {
		page = 1
	}
	out := &ec2.DescribeNetworkInterfacesOutput{NetworkInterfaces: f.pages[page]}
	if page+1 < len(f.pages) {
		out.NextToken = aws.String("next")
	}
	return out, nil
}

func (f *fakeENIAPI) DeleteNetworkInterface(_ context.Context, in *ec2.DeleteNetworkInterfaceInput, _ ...func(*ec2.Options)) (*ec2.DeleteNetworkInterfaceOutput, error) {
	id := aws.ToString(in.NetworkInterfaceId)
	if id == f.failOn {
		return nil, errors.New("in use")
	}
	f.deleted = append(f.deleted, id)
	return &ec2.DeleteNetworkInterfaceOutput{}, nil
}

// eni builds a network interface for the fake.
func eni(id, vpc string, status ec2types.NetworkInterfaceStatus, cluster string, attached bool) ec2types.NetworkInterface {
	ni := ec2types.NetworkInterface{NetworkInterfaceId: aws.String(id), VpcId: aws.String(vpc), Status: status}
	if cluster != "" {
		ni.TagSet = []ec2types.Tag{{Key: aws.String(CNIClusterTag), Value: aws.String(cluster)}}
	}
	if attached {
		ni.Attachment = &ec2types.NetworkInterfaceAttachment{}
	}
	return ni
}

// TestReapLeakedCNIInterfaces pins what the reaper deletes: only this cluster's unattached CNI
// interfaces in this VPC, across pages, even when the API returns more than the filter asked for.
func TestReapLeakedCNIInterfaces(t *testing.T) {
	avail := ec2types.NetworkInterfaceStatusAvailable
	f := &fakeENIAPI{pages: [][]ec2types.NetworkInterface{
		{
			eni("eni-leaked-1", "vpc-1", avail, "env-a", false),
			eni("eni-other-cluster", "vpc-1", avail, "env-b", false),
			eni("eni-attached", "vpc-1", avail, "env-a", true),
		},
		{
			eni("eni-in-use", "vpc-1", ec2types.NetworkInterfaceStatusInUse, "env-a", false),
			eni("eni-other-vpc", "vpc-2", avail, "env-a", false),
			eni("eni-untagged", "vpc-1", avail, "", false),
			eni("eni-leaked-2", "vpc-1", avail, "env-a", false),
		},
	}}
	got, err := reapLeakedCNIInterfaces(context.Background(), f, "vpc-1", "env-a")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"eni-leaked-1", "eni-leaked-2"}
	if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(f.deleted, want) {
		t.Fatalf("deleted %v (reported %v), want %v", f.deleted, got, want)
	}
	names := map[string][]string{}
	for _, fl := range f.filters {
		names[aws.ToString(fl.Name)] = fl.Values
	}
	if names["vpc-id"][0] != "vpc-1" || names["status"][0] != "available" || names["tag:"+CNIClusterTag][0] != "env-a" {
		t.Errorf("filters = %v, want the VPC, available and this cluster's CNI tag", names)
	}
}

// TestReapLeakedCNIInterfaces_EdgeCases pins the empty selections and the error paths.
func TestReapLeakedCNIInterfaces_EdgeCases(t *testing.T) {
	f := &fakeENIAPI{pages: [][]ec2types.NetworkInterface{{eni("eni-1", "vpc-1", ec2types.NetworkInterfaceStatusAvailable, "env-a", false)}}}
	for _, args := range [][2]string{{"", "env-a"}, {"vpc-1", ""}} {
		if got, err := reapLeakedCNIInterfaces(context.Background(), f, args[0], args[1]); got != nil || err != nil {
			t.Errorf("%q: got %v, %v; want nothing selected", args, got, err)
		}
	}
	if got, err := ReapLeakedCNIInterfaces(context.Background(), "us-east-1", "", "env-a"); got != nil || err != nil {
		t.Errorf("no VPC: got %v, %v; want nothing selected", got, err)
	}

	f.failOn = "eni-1"
	got, err := reapLeakedCNIInterfaces(context.Background(), f, "vpc-1", "env-a")
	if err == nil || len(got) != 0 {
		t.Errorf("a failed delete: got %v, %v; want an error and nothing reported deleted", got, err)
	}

	if _, err := reapLeakedCNIInterfaces(context.Background(), &fakeENIAPI{describeE: errors.New("denied")}, "vpc-1", "env-a"); err == nil {
		t.Error("a failed list must be an error")
	}
}

// TestLoadBalancerInterfaces pins the selection (this VPC, ELB-owned) and paging.
func TestLoadBalancerInterfaces(t *testing.T) {
	f := &fakeENIAPI{pages: [][]ec2types.NetworkInterface{
		{eni("eni-elb-1", "vpc-1", ec2types.NetworkInterfaceStatusInUse, "", true)},
		{eni("eni-elb-other-vpc", "vpc-2", ec2types.NetworkInterfaceStatusInUse, "", true), eni("eni-elb-2", "vpc-1", ec2types.NetworkInterfaceStatusInUse, "", true)},
	}}
	got, err := loadBalancerInterfaces(context.Background(), f, "vpc-1")
	if err != nil || !reflect.DeepEqual(got, []string{"eni-elb-1", "eni-elb-2"}) {
		t.Fatalf("got %v, %v", got, err)
	}
	names := map[string][]string{}
	for _, fl := range f.filters {
		names[aws.ToString(fl.Name)] = fl.Values
	}
	if names["description"][0] != "ELB *" || names["vpc-id"][0] != "vpc-1" {
		t.Errorf("filters = %v", names)
	}
	if got, err := LoadBalancerInterfacesIn(context.Background(), "us-east-1", ""); got != nil || err != nil {
		t.Errorf("no VPC: got %v, %v", got, err)
	}
	if _, err := loadBalancerInterfaces(context.Background(), &fakeENIAPI{describeE: errors.New("denied")}, "vpc-1"); err == nil {
		t.Error("a failed list must be an error")
	}
}

// TestWaitUntilGone pins the three ends of the wait: gone, timed out with what was last seen, and a
// failing list that never reads as gone.
func TestWaitUntilGone(t *testing.T) {
	answers := [][]string{{"a", "b"}, {"a"}, nil}
	i := 0
	left, err := WaitUntilGone(context.Background(), time.Second, time.Millisecond, func(context.Context) ([]string, error) {
		a := answers[i]
		i++
		return a, nil
	})
	if left != nil || err != nil || i != 3 {
		t.Fatalf("gone: got %v, %v after %d lists", left, err, i)
	}

	left, err = WaitUntilGone(context.Background(), 20*time.Millisecond, time.Millisecond, func(context.Context) ([]string, error) {
		return []string{"held"}, nil
	})
	if err != nil || !reflect.DeepEqual(left, []string{"held"}) {
		t.Fatalf("timeout: got %v, %v", left, err)
	}

	calls := 0
	left, err = WaitUntilGone(context.Background(), 20*time.Millisecond, time.Millisecond, func(context.Context) ([]string, error) {
		calls++
		if calls == 1 {
			return []string{"seen"}, nil
		}
		return nil, errors.New("throttled")
	})
	if err == nil || !reflect.DeepEqual(left, []string{"seen"}) {
		t.Fatalf("failing list: got %v, %v; want the last answer and the error", left, err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := WaitUntilGone(ctx, time.Minute, time.Minute, func(context.Context) ([]string, error) { return []string{"x"}, nil }); err == nil {
		t.Error("a cancelled wait must return the context's error")
	}
}

// TestENIHelpersReachTheEC2API drives the exported helpers through a real SDK client against a local
// endpoint answering an empty DescribeNetworkInterfaces, so the client wiring is exercised too.
func TestENIHelpersReachTheEC2API(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/xml")
		_, _ = w.Write([]byte(`<DescribeNetworkInterfacesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r</requestId><networkInterfaceSet/></DescribeNetworkInterfacesResponse>`))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("AWS_ENDPOINT_URL", srv.URL)
	t.Setenv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "secret")
	t.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	t.Setenv("AWS_CONFIG_FILE", "/nonexistent")
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", "/nonexistent")
	t.Setenv("AWS_PROFILE", "")
	t.Setenv("AWS_DEFAULT_PROFILE", "")

	if got, err := ReapLeakedCNIInterfaces(context.Background(), "us-east-1", "vpc-1", "env-a"); err != nil || len(got) != 0 {
		t.Errorf("reap: got %v, %v; want nothing deleted", got, err)
	}
	if got, err := LoadBalancerInterfacesIn(context.Background(), "us-east-1", "vpc-1"); err != nil || len(got) != 0 {
		t.Errorf("load-balancer interfaces: got %v, %v; want none", got, err)
	}
}

// TestENIHelpersReportAConfigError pins that a credential configuration that cannot load is an error,
// never an empty answer.
func TestENIHelpersReportAConfigError(t *testing.T) {
	t.Setenv("AWS_CONFIG_FILE", "/nonexistent")
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", "/nonexistent")
	t.Setenv("AWS_PROFILE", "no-such-profile")
	if _, err := ReapLeakedCNIInterfaces(context.Background(), "us-east-1", "vpc-1", "env-a"); err == nil {
		t.Error("reap: want the configuration error")
	}
	if _, err := LoadBalancerInterfacesIn(context.Background(), "us-east-1", "vpc-1"); err == nil {
		t.Error("load-balancer interfaces: want the configuration error")
	}
}
