// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloudshell

import (
	"fmt"
	"os"
	"strings"
)

// EnsureAws verifies the aws CLI is installed.
func EnsureAws() error {
	if !have("aws") {
		return ErrAwsNotFound
	}
	return nil
}

// EnsureAz verifies the az CLI is installed.
func EnsureAz() error {
	if !have("az") {
		return ErrAzNotFound
	}
	return nil
}

// EnsureAliyun verifies the aliyun CLI is installed.
func EnsureAliyun() error {
	if !have("aliyun") {
		return ErrAliyunNotFound
	}
	return nil
}

// RunAlibabaSetup writes the embedded installer to a temp file, runs it with the user's local
// aliyun login (federating to the given Alethia issuer), and returns the created RAM role ARN
// parsed from the CONFIG block. Keyless + account-free — Alethia never receives Alibaba creds.
// subject is the organization's connector subject, which the RAM role's trust pins.
func RunAlibabaSetup(script, issuerURL, subject string) (string, error) {
	path, cleanup, err := writeTemp("alethia-alibaba-setup-*.sh", script)
	if err != nil {
		return "", err
	}
	defer cleanup()

	output, err := runStreamingEnv([]string{subjectEnv(subject)}, "bash", path, issuerURL)
	if err != nil {
		return "", fmt.Errorf("alibaba setup failed: %w", err)
	}

	block, ok := extractBetweenMarkers(output)
	if !ok {
		return "", fmt.Errorf("could not find config in setup output")
	}
	roleArn := parseKeyValues(block)["role_arn"]
	if roleArn == "" {
		return "", fmt.Errorf("alibaba setup did not return a role ARN")
	}
	return roleArn, nil
}

// RunAwsBootstrap writes the CloudFormation template to a temp file, deploys it so the customer's role
// trusts the given Alethia issuer (keyless, no external id), and returns the created role ARN from the
// stack outputs. Uses the user's locally configured aws credentials. subject is the organization's
// connector subject, which the role's trust pins.
func RunAwsBootstrap(template, issuerURL, subject, region, roleName, stackName string) (string, error) {
	path, cleanup, err := writeTemp("alethia-bootstrap-*.yaml", template)
	if err != nil {
		return "", err
	}
	defer cleanup()

	deployArgs := []string{
		"cloudformation", "deploy",
		"--template-file", path,
		"--stack-name", stackName,
		"--capabilities", "CAPABILITY_NAMED_IAM",
		"--parameter-overrides",
		fmt.Sprintf("IssuerUrl=%s", issuerURL),
		fmt.Sprintf("WorkloadSubject=%s", subject),
		fmt.Sprintf("RoleName=%s", roleName),
	}
	if region != "" {
		deployArgs = append(deployArgs, "--region", region)
	}
	if _, err := runStreaming("aws", deployArgs...); err != nil {
		return "", fmt.Errorf("cloudformation deploy failed: %w", err)
	}

	queryArgs := []string{
		"cloudformation", "describe-stacks",
		"--stack-name", stackName,
		"--query", "Stacks[0].Outputs[?OutputKey=='RoleArn'].OutputValue",
		"--output", "text",
	}
	if region != "" {
		queryArgs = append(queryArgs, "--region", region)
	}
	roleArn, err := runCapture("aws", queryArgs...)
	if err != nil {
		return "", fmt.Errorf("failed to read stack outputs: %w", err)
	}
	if roleArn == "" {
		return "", fmt.Errorf("stack did not produce a RoleArn output")
	}
	return roleArn, nil
}

// RunAwsSetupScript writes the embedded installer to a temp file, runs it with the user's local
// aws login (federating to the given Alethia issuer), and returns the created IAM role ARN parsed
// from the CONFIG block. Keyless — direct OIDC, no external id.
// subject is the organization's connector subject, which the role's trust pins.
func RunAwsSetupScript(script, issuerURL, subject string) (string, error) {
	path, cleanup, err := writeTemp("alethia-aws-setup-*.sh", script)
	if err != nil {
		return "", err
	}
	defer cleanup()

	output, err := runStreamingEnv([]string{subjectEnv(subject)}, "bash", path, issuerURL)
	if err != nil {
		return "", fmt.Errorf("aws setup failed: %w", err)
	}

	block, ok := extractBetweenMarkers(output)
	if !ok {
		return "", fmt.Errorf("could not find config in setup output")
	}
	roleArn := parseKeyValues(block)["role_arn"]
	if roleArn == "" {
		return "", fmt.Errorf("aws setup did not return a role ARN")
	}
	return roleArn, nil
}

// AzureIDs holds the federated identity values captured from the Azure setup.
type AzureIDs struct {
	TenantID       string
	ClientID       string
	SubscriptionID string
	// ResourceGroup is the one group a resource-group-scoped setup assigned the role on, as the setup
	// printed it (`resource_group=`); empty for the subscription scope.
	ResourceGroup string
}

// The environment variables alethia-azure-setup.sh reads its scope from. Named once, here, so the CLI
// sets exactly what the script reads (TestAzureSetupScopeEnvMatchesTheScript pins it).
const (
	AzureResourceGroupEnv         = "ALETHIA_AZURE_RESOURCE_GROUP"
	AzureIdentityResourceGroupEnv = "ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP"
)

// AzureSetupScope is the scope the Azure setup creates the connection with. The zero value is the
// subscription scope.
type AzureSetupScope struct {
	// ResourceGroup scopes the provisioner role to this one group.
	ResourceGroup string
	// IdentityResourceGroup is an existing group to hold the managed identity, instead of the
	// setup's own; never ResourceGroup.
	IdentityResourceGroup string
}

// Env is the scope as the environment assignments the setup script reads.
func (s AzureSetupScope) Env() []string {
	var env []string
	if s.ResourceGroup != "" {
		env = append(env, AzureResourceGroupEnv+"="+s.ResourceGroup)
	}
	if s.IdentityResourceGroup != "" {
		env = append(env, AzureIdentityResourceGroupEnv+"="+s.IdentityResourceGroup)
	}
	return env
}

// RunAzureSetup writes the embedded installer to a temp file, runs it against
// the given subscription using the user's local az login, and returns the
// captured tenant/client/subscription IDs. The script creates a managed identity
// in the subscription and prints its client id — no platform app id is injected.
// subject is the organization's connector subject, which the federated credential pins.
func RunAzureSetup(script, subscriptionID, subject string) (*AzureIDs, error) {
	return RunAzureSetupScoped(script, subscriptionID, subject, AzureSetupScope{})
}

// RunAzureSetupScoped is RunAzureSetup with a scope: the resource group the role is assigned on, and
// the group the identity lives in, passed as the environment the script reads.
func RunAzureSetupScoped(script, subscriptionID, subject string, scope AzureSetupScope) (*AzureIDs, error) {
	path, cleanup, err := writeTemp("alethia-azure-setup-*.sh", script)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	env := append([]string{subjectEnv(subject)}, scope.Env()...)
	output, err := runStreamingEnv(env, "bash", path, subscriptionID)
	if err != nil {
		return nil, fmt.Errorf("azure setup failed: %w", err)
	}

	block, ok := extractBetweenMarkers(output)
	if !ok {
		return nil, fmt.Errorf("could not find config in setup output")
	}

	values := parseKeyValues(block)
	ids := &AzureIDs{
		TenantID:       values["tenant_id"],
		ClientID:       values["client_id"],
		SubscriptionID: values["subscription_id"],
		ResourceGroup:  values["resource_group"],
	}
	if ids.TenantID == "" || ids.ClientID == "" || ids.SubscriptionID == "" {
		return nil, fmt.Errorf("azure setup did not return all required IDs")
	}
	// A scoped setup that printed no group (or another one) did not do what was asked: storing the
	// connection without it would deploy as if subscription-scoped into a group-scoped role.
	if scope.ResourceGroup != "" && !strings.EqualFold(ids.ResourceGroup, scope.ResourceGroup) {
		return nil, fmt.Errorf("azure setup was asked for resource group %q but reported %q", scope.ResourceGroup, ids.ResourceGroup)
	}
	return ids, nil
}

// subjectEnv is the environment assignment every setup script reads the connector subject from.
func subjectEnv(subject string) string {
	return "ALETHIA_CONNECTOR_SUBJECT=" + subject
}

// writeTemp writes content to a temp file and returns its path plus a cleanup func.
func writeTemp(pattern, content string) (string, func(), error) {
	f, err := os.CreateTemp("", pattern)
	if err != nil {
		return "", nil, err
	}
	if _, err := f.WriteString(content); err != nil {
		f.Close()
		os.Remove(f.Name())
		return "", nil, err
	}
	f.Close()
	return f.Name(), func() { os.Remove(f.Name()) }, nil
}

// parseKeyValues parses simple "key=value" lines into a map.
func parseKeyValues(block string) map[string]string {
	result := map[string]string{}
	for _, line := range strings.Split(block, "\n") {
		line = strings.TrimSpace(line)
		if i := strings.IndexByte(line, '='); i != -1 {
			result[strings.TrimSpace(line[:i])] = strings.TrimSpace(line[i+1:])
		}
	}
	return result
}
