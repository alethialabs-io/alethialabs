# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/eks that the existing suites do not cover.
#
# node_groups.tftest.hcl and nodepool_contract.tftest.hcl pin the managed node groups;
# checks_cluster_optional.tftest.hcl pins that the cluster is optional; checks_irsa_subjects.tftest.hcl
# pins the ServiceAccounts trusted by the IRSA roles in the ROOT's irsa.tf. This file pins the
# module's own half: the names of the five IRSA roles in modules/eks, the four policies it writes,
# the EBS CSI add-on, the cluster-admin access entries, the no-admin guard, and the root outputs that
# read the module.
#
# The cluster is created inside an upstream module, and a test can read a module's outputs but not
# its resources. So the cluster's name, role name and log group name are asserted (upstream
# outputs); endpoint access, the authentication mode, secrets encryption and the add-on list are
# inputs to that module and are not reachable here.
#
# The trust documents are rendered inside the upstream IRSA module by an `aws_iam_policy_document`
# data source, which returns the mock's JSON. So the trusted ServiceAccounts are pinned by a Go test
# that parses every .tf file of the module (TestAWSEKSModuleIRSARolesTrustExactServiceAccounts in
# packages/core/cloud), not here.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  mock_data "aws_partition" {
    defaults = {
      partition  = "aws"
      dns_suffix = "amazonaws.com"
    }
  }
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "270587882865"
      arn        = "arn:aws:iam::270587882865:role/e2e"
      user_id    = "AROAEXAMPLE:e2e"
    }
  }
  mock_data "aws_iam_session_context" {
    defaults = {
      issuer_arn  = "arn:aws:iam::270587882865:role/e2e"
      issuer_id   = "AROAEXAMPLE"
      issuer_name = "e2e"
    }
  }

  mock_resource "aws_iam_policy" {
    defaults = {
      arn = "arn:aws:iam::270587882865:policy/mock"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::270587882865:role/mock"
    }
  }

  mock_resource "aws_eks_cluster" {
    defaults = {
      arn                   = "arn:aws:eks:us-east-1:270587882865:cluster/mock"
      certificate_authority = [{ data = "bW9jaw==" }]
      identity              = [{ oidc = [{ issuer = "https://oidc.eks.us-east-1.amazonaws.com/id/MOCK" }] }]
    }
  }

  mock_resource "aws_launch_template" {
    defaults = {
      id = "lt-0123456789abcdef0"
    }
  }

  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-east-1:270587882865:key/1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809"
    }
  }

  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:us-east-1:270587882865:mock-karpenter"
    }
  }
  mock_data "aws_eks_addon_version" {
    defaults = {
      version = "v1.0.0-eksbuild.1"
    }
  }
}

mock_provider "aws" {
  alias = "virginia"
}

mock_provider "random" {}

# Root inputs, used by the runs that plan the whole template. Same input contract as
# checks_cluster_optional.tftest.hcl.
variables {
  aws_account_id = "270587882865"
  region         = "us-east-1"
  vpc_cidr       = "10.0.0.0/16"
  environment    = "production"
  project_name   = "alethia-nl"

  provision_eks = false

  rds_iam_irsa           = false
  rds_iam_auth_enabled   = false
  enable_karpenter       = false
  registry_pull_provider = "native"
  provision_ecr          = false
  create_rds             = false

  sqs_queues                       = {}
  sns_topics                       = {}
  create_elasticache_redis         = false
  redis_cluster_size               = 1
  redis_cluster_mode_enabled       = false
  redis_instance_type              = "cache.t3.micro"
  redis_engine_version             = "7.1"
  redis_family                     = "redis7"
  redis_allowed_cidr_blocks        = []
  redis_allowed_security_group_ids = []
  redis_cloudwatch_logs_enabled    = false
  custom_secrets                   = []
  ddb_table_configuration          = []
  ddb_global_table_configuration   = []
  waf_logging_enabled              = false
  waf_log_retention_days           = 14
  waf_sampled_requests_enabled     = false
  waf_webacl_cloudwatch_enabled    = false
}

################################################################################
# The module on its own
################################################################################

# One run carries the whole module, because each module-level run installs its own copy of the
# upstream cluster and IRSA modules.
run "role_names_policies_addon_and_access_entries" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    aws_region               = "us-east-1"
    environment              = "production"
    eks_cluster_name         = "eks-ue1-production-alethia-nl"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3", "subnet-0123456789abcdef4", "subnet-0123456789abcdef5"]
    eks_tags                 = { team = "platform" }
    external_dns_zone_id     = "Z0000000000000000000"
    secrets_kms_key_arns     = ["arn:aws:kms:us-east-1:270587882865:key/1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809"]
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:ue1-production-alethia-nl-*"]
    cluster_admins = [
      { username = "alice", path = "/" },
      { username = "bob" },
    ]
  }

  # Upgrade policy. Left out, the EKS API creates the cluster on EXTENDED support, which bills the
  # extended rate once the version leaves standard support. The module states STANDARD by default.
  assert {
    condition     = local.upgrade_policy == { support_type = "STANDARD" }
    error_message = "The cluster must be created with upgrade_policy.support_type = STANDARD unless the caller chose EXTENDED; an unset policy is EXTENDED at the EKS API."
  }

  # Names.
  assert {
    condition = alltrue([
      module.eks.cluster_name == "eks-ue1-production-alethia-nl",
      output.eks_cluster_id == "eks-ue1-production-alethia-nl",
      module.eks.cluster_iam_role_name == "eks-ue1-production-alethia-nl-cluster",
      module.eks.cloudwatch_log_group_name == "/aws/eks/eks-ue1-production-alethia-nl/cluster",
    ])
    error_message = "The cluster takes eks_cluster_name; its role is '<name>-cluster' and its log group '/aws/eks/<name>/cluster'."
  }

  assert {
    condition = alltrue([
      module.vpc_cni_irsa.iam_role_name == "AmazonEKS-VPC-CNI-eks-ue1-production-alethia-nl",
      module.irsa-ebs-csi.iam_role_name == "AmazonEKS-EBS-CSI-eks-ue1-production-alethia-nl",
      module.iam_assumable_role_admin_secrets_operator.iam_role_name == "eks-ue1-production-alethia-nl-secrets-operator",
      module.iam_assumable_role_external_dns.iam_role_name == "eks-ue1-production-alethia-nl-external-dns",
      module.iam_assumable_role_admin_aws_load_balancer_controller.iam_role_name == "aws-load-balancer-controller-eks-ue1-production-alethia-nl",
    ])
    error_message = "The five IRSA roles are named from the cluster name. A changed name is a replaced role, and the ServiceAccount annotations rendered elsewhere point at these."
  }

  assert {
    condition = alltrue([
      output.eks_irsa_external_dns_arn == module.iam_assumable_role_external_dns.iam_role_arn,
      output.eks_irsa_external_secrets_arn == module.iam_assumable_role_admin_secrets_operator.iam_role_arn,
      output.eks_irsa_alb_controller_arn == module.iam_assumable_role_admin_aws_load_balancer_controller.iam_role_arn,
      output.oidc_provider_arn == module.eks.oidc_provider_arn,
      output.node_security_group_id == module.eks.node_security_group_id,
    ])
    error_message = "Each role output must be the role it is named after."
  }

  # Policies. These three are inline documents, so they are real under a mocked provider.
  assert {
    condition = alltrue([
      aws_iam_policy.vpc_cni_subnet_discovery.name_prefix == "AmazonEKS-VPC-CNI-SubnetDiscovery",
      aws_iam_policy.external_dns.name_prefix == "eks-ue1-production-alethia-nl-external-dns-",
      aws_iam_policy.secrets_operator.name_prefix == "eks-ue1-production-alethia-nl-secrets-operator-policy",
      aws_iam_policy.aws_load_balancer_controller.name_prefix == "aws-load-balancer-controller",
    ])
    error_message = "The four policies are created by name prefix, with these prefixes."
  }

  assert {
    condition     = length(jsondecode(aws_iam_policy.external_dns.policy).Statement) == 2
    error_message = "The external-dns policy holds exactly two statements."
  }

  assert {
    condition = alltrue([
      toset(jsondecode(aws_iam_policy.external_dns.policy).Statement[0].Action) == toset(["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets"]),
      jsondecode(aws_iam_policy.external_dns.policy).Statement[0].Resource == "arn:aws:route53:::hostedzone/Z0000000000000000000",
    ])
    error_message = "Record changes are allowed in the project's one hosted zone only."
  }

  assert {
    condition = alltrue([
      toset(jsondecode(aws_iam_policy.external_dns.policy).Statement[1].Action) == toset(["route53:GetChange", "route53:ListHostedZones", "route53:ListHostedZonesByName", "route53:ListTagsForResource"]),
      jsondecode(aws_iam_policy.external_dns.policy).Statement[1].Resource == "*",
    ])
    error_message = "The account-wide statement holds read and list actions only."
  }

  assert {
    condition     = length(jsondecode(aws_iam_policy.secrets_operator.policy).Statement) == 2
    error_message = "The secrets operator policy holds exactly two statements."
  }

  assert {
    condition = alltrue([
      toset(jsondecode(aws_iam_policy.secrets_operator.policy).Statement[0].Action) == toset(["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]),
      jsondecode(aws_iam_policy.secrets_operator.policy).Statement[0].Resource == ["arn:aws:secretsmanager:us-east-1:270587882865:secret:ue1-production-alethia-nl-*"],
    ])
    error_message = "The secrets operator may read the given secrets and no others."
  }

  assert {
    condition = alltrue([
      jsondecode(aws_iam_policy.secrets_operator.policy).Statement[1].Action == "kms:Decrypt",
      jsondecode(aws_iam_policy.secrets_operator.policy).Statement[1].Resource == ["arn:aws:kms:us-east-1:270587882865:key/1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809"],
    ])
    error_message = "The secrets operator may decrypt with the given keys and no others."
  }

  assert {
    condition     = alltrue([for s in jsondecode(aws_iam_policy.secrets_operator.policy).Statement : s.Effect == "Allow"]) && alltrue([for s in jsondecode(aws_iam_policy.external_dns.policy).Statement : s.Effect == "Allow"])
    error_message = "Neither policy carries a Deny statement."
  }

  # The EBS CSI add-on.
  assert {
    condition = alltrue([
      aws_eks_addon.ebs-csi.addon_name == "aws-ebs-csi-driver",
      aws_eks_addon.ebs-csi.cluster_name == "eks-ue1-production-alethia-nl",
      aws_eks_addon.ebs-csi.service_account_role_arn == module.irsa-ebs-csi.iam_role_arn,
      aws_eks_addon.ebs-csi.addon_version == "v1.0.0-eksbuild.1",
    ])
    error_message = "The EBS CSI driver is installed as an add-on on this cluster, under its own IRSA role, at the version the lookup returns."
  }

  assert {
    condition     = jsondecode(aws_eks_addon.ebs-csi.configuration_values) == { controller = { extraVolumeTags = { team = "platform" } } }
    error_message = "The driver stamps eks_tags on every volume it creates."
  }

  assert {
    condition     = aws_eks_addon.ebs-csi.tags == tomap({ team = "platform", eks_addon = "ebs_csi" })
    error_message = "The add-on carries eks_tags plus eks_addon = ebs_csi."
  }

  # Cluster admins.
  assert {
    condition     = toset(keys(output.cluster_access_entries)) == toset(["alice", "bob"])
    error_message = "Each cluster admin becomes one access entry, keyed by username."
  }

  assert {
    condition = alltrue([
      output.cluster_access_entries["alice"].principal_arn == "arn:aws:iam::270587882865:user/alice",
      output.cluster_access_entries["bob"].principal_arn == "arn:aws:iam::270587882865:user/users/bob",
    ])
    error_message = "An admin's principal is the IAM user at '<path><username>' in the caller's account; the path defaults to /users/."
  }

  assert {
    condition = alltrue([
      for entry in values(output.cluster_access_entries) :
      entry.type == "STANDARD" &&
      entry.policy_associations.admin.policy_arn == "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy" &&
      entry.policy_associations.admin.access_scope.type == "cluster"
    ])
    error_message = "A cluster admin gets the cluster-admin access policy at cluster scope."
  }
}

run "the_external_dns_policy_names_a_placeholder_zone_when_none_is_given" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    aws_region               = "us-east-1"
    environment              = "production"
    eks_cluster_name         = "eks-ue1-production-alethia-nl"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3", "subnet-0123456789abcdef4", "subnet-0123456789abcdef5"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:ue1-production-alethia-nl-*"]
  }

  assert {
    condition     = jsondecode(aws_iam_policy.external_dns.policy).Statement[0].Resource == "arn:aws:route53:::hostedzone/00000000"
    error_message = "With no zone id the record-change statement must name a placeholder zone, never '*'."
  }

  assert {
    condition     = length(output.cluster_access_entries) == 0
    error_message = "With no cluster admins and no access entries the module adds none; the apply identity is the cluster's admin."
  }
}

# With no secrets key the external-secrets role holds the read statement alone.
run "the_secrets_operator_gets_no_decrypt_statement_without_a_key" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    aws_region               = "us-east-1"
    environment              = "production"
    eks_cluster_name         = "eks-ue1-production-alethia-nl"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3", "subnet-0123456789abcdef4", "subnet-0123456789abcdef5"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:ue1-production-alethia-nl-*"]
  }

  assert {
    condition = alltrue([
      length(jsondecode(aws_iam_policy.secrets_operator.policy).Statement) == 1,
      jsondecode(aws_iam_policy.secrets_operator.policy).Statement[0].Sid == "ReadProjectSecrets",
    ])
    error_message = "With no key the secrets operator policy holds the read statement only."
  }
}

run "a_wildcard_secrets_key_is_refused" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    eks_cluster_name         = "eks-ue1-production-alethia-nl"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3"]
    secrets_kms_key_arns     = ["*"]
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:ue1-production-alethia-nl-*"]
  }

  expect_failures = [
    var.secrets_kms_key_arns,
  ]
}

run "a_cluster_with_no_admin_at_all_is_refused" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    aws_region               = "us-east-1"
    environment              = "production"
    eks_cluster_name         = "eks-ue1-production-alethia-nl"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3", "subnet-0123456789abcdef4", "subnet-0123456789abcdef5"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:ue1-production-alethia-nl-*"]
    enable_creator_admin     = false
  }

  expect_failures = [terraform_data.cluster_access_guard]
}

# The module as the root calls it by default, for project alethia-nl in us-east-1: every deployed name
# and description. A changed role name, policy name prefix or policy description replaces the
# resource, so each is pinned here. The trusted ServiceAccounts of each role are pinned by the Go
# test named at the top of this file.
run "the_root_default_call_names_every_role_and_policy" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    aws_region               = "us-east-1"
    environment              = "production"
    eks_cluster_name         = "eks-ue1-production-alethia-nl"
    eks_cluster_version      = "1.35"
    allow_long_names         = "true"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3", "subnet-0123456789abcdef4", "subnet-0123456789abcdef5"]
    eks_instance_types       = ["t3.large"]
    external_dns_zone_id     = "Z0000000000000000000"
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:ue1-production-alethia-nl-*"]
  }

  assert {
    condition = alltrue([
      module.eks.cluster_iam_role_name == "eks-ue1-production-alethia-nl-cluster",
      module.eks.eks_managed_node_groups["eks_workers"].iam_role_name == "eks-ue1-production-alethia-nl-ng-eks-node-group",
      output.node_iam_role_name == "eks-ue1-production-alethia-nl-ng-eks-node-group",
    ])
    error_message = "The cluster role is '<cluster>-cluster' and the eks_workers node role '<cluster>-ng-eks-node-group', both exact names."
  }

  assert {
    condition = alltrue([
      module.vpc_cni_irsa.iam_role_name == "AmazonEKS-VPC-CNI-eks-ue1-production-alethia-nl",
      module.irsa-ebs-csi.iam_role_name == "AmazonEKS-EBS-CSI-eks-ue1-production-alethia-nl",
      module.iam_assumable_role_admin_secrets_operator.iam_role_name == "eks-ue1-production-alethia-nl-secrets-operator",
      module.iam_assumable_role_external_dns.iam_role_name == "eks-ue1-production-alethia-nl-external-dns",
      module.iam_assumable_role_admin_aws_load_balancer_controller.iam_role_name == "aws-load-balancer-controller-eks-ue1-production-alethia-nl",
    ])
    error_message = "The five workload roles keep their names; a changed name replaces the role."
  }

  assert {
    condition = alltrue([
      module.vpc_cni_irsa.iam_role_path == "/",
      module.iam_assumable_role_admin_secrets_operator.iam_role_path == "/",
    ])
    error_message = "The workload roles live at path '/'; the root derives the secrets-operator role name from its ARN's last segment."
  }

  assert {
    condition = alltrue([
      aws_iam_policy.vpc_cni_subnet_discovery.name_prefix == "AmazonEKS-VPC-CNI-SubnetDiscovery",
      aws_iam_policy.external_dns.name_prefix == "eks-ue1-production-alethia-nl-external-dns-",
      aws_iam_policy.secrets_operator.name_prefix == "eks-ue1-production-alethia-nl-secrets-operator-policy",
      aws_iam_policy.aws_load_balancer_controller.name_prefix == "aws-load-balancer-controller",
    ])
    error_message = "The four policies keep their name prefixes; a changed prefix replaces the policy."
  }

  assert {
    condition = alltrue([
      aws_iam_policy.vpc_cni_subnet_discovery.description == "ec2:DescribeSubnets for the VPC CNI's subnet discovery on eks-ue1-production-alethia-nl — absent from the pinned iam module's generated policy.",
      aws_iam_policy.external_dns.description == "Route53 access for the project's external-dns hosted zone",
      aws_iam_policy.secrets_operator.description == "EKS external-secrets-operator  policy for cluster eks-ue1-production-alethia-nl",
      aws_iam_policy.aws_load_balancer_controller.description == "EKS aws-load-balancer-controller policy for cluster eks-ue1-production-alethia-nl",
    ])
    error_message = "IAM cannot update a policy description, so a changed description replaces the policy."
  }

  # The controller policy is the one published for the installed controller version (path.module is
  # the module under test here).
  assert {
    condition     = jsondecode(aws_iam_policy.aws_load_balancer_controller.policy) == jsondecode(file("${path.module}/policies/aws-load-balancer-controller-v2.7.1.json"))
    error_message = "The load balancer controller policy must be the checked-in policy for controller v2.7.1."
  }

  assert {
    condition = contains(flatten([
      for s in jsondecode(aws_iam_policy.aws_load_balancer_controller.policy).Statement : s.Action if s.Effect == "Allow"
    ]), "elasticloadbalancing:DescribeTrustStores")
    error_message = "Controller v2.7.1 reads trust stores; its policy must allow elasticloadbalancing:DescribeTrustStores."
  }

  assert {
    condition     = length(jsondecode(aws_iam_policy.aws_load_balancer_controller.policy).Statement) == 16
    error_message = "The controller's v2.7.1 policy holds sixteen statements."
  }

  assert {
    condition     = jsondecode(aws_eks_addon.ebs-csi.configuration_values) == { controller = { extraVolumeTags = {} } } && aws_eks_addon.ebs-csi.resolve_conflicts_on_create == "OVERWRITE"
    error_message = "With no tags the driver stamps none, and the add-on overwrites conflicts when it is created."
  }

  assert {
    condition     = length(output.cluster_access_entries) == 0
    error_message = "The root's default call adds no access entry besides the apply identity's."
  }
}

# The module's own refusals, each a plan-time error instead of a failed apply:
#   · a 36-character cluster name, whose load balancer controller role would pass IAM's 64 characters
#     and whose eks_workers node group name prefix would pass the 37 EKS allows;
#   · one username twice in cluster_admins;
#   · no secret for the external-secrets role to read.
run "refuses_a_long_cluster_name_a_repeated_admin_and_no_secret" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    eks_cluster_name         = "eks-ue1-production-a-36-character-ab"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = []
    cluster_admins = [
      { username = "alice" },
      { username = "alice", path = "/" },
    ]
  }

  expect_failures = [
    var.eks_cluster_name,
    var.cluster_admins,
    var.secret_resource_arns,
  ]
}

# 34 characters is refused by the node group name prefix alone.
run "refuses_a_34_character_cluster_name" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    eks_cluster_name         = "eks-ue1-production-a-34-character-"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:x-*"]
  }

  expect_failures = [var.eks_cluster_name]
}

# 33 characters is the longest name whose node group prefix and roles all fit.
run "accepts_a_33_character_cluster_name" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    eks_cluster_name         = "eks-ue1-production-a-33-character"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:x-*"]
  }

  assert {
    condition = (
      length(module.iam_assumable_role_admin_aws_load_balancer_controller.iam_role_name) == 62 &&
      length("${output.managed_node_groups.eks_workers.name}-") == 37
    )
    error_message = "A 33-character cluster name gives a 62-character load balancer controller role and a 37-character node group name prefix."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_names_the_cluster_and_exports_it" {
  command = plan

  variables {
    provision_eks = true
  }

  assert {
    condition     = output.eks_cluster_name == "eks-ue1-production-alethia-nl"
    error_message = "The root names the cluster 'eks-<region short>-<environment>-<project>'. Got ${coalesce(output.eks_cluster_name, "null")}."
  }

  assert {
    condition = alltrue([
      output.eks_cluster_arn == "arn:aws:eks:us-east-1:270587882865:cluster/mock",
      output.eks_cluster_endpoint != null,
      output.eks_irsa_external_dns_arn == "arn:aws:iam::270587882865:role/mock",
      output.eks_irsa_alb_controller_arn == "arn:aws:iam::270587882865:role/mock",
      output.eks_irsa_external_secrets_arn == "arn:aws:iam::270587882865:role/mock",
      output.node_iam_role_name != null,
      output.node_security_group != null,
    ])
    error_message = "With a cluster every cluster output must resolve."
  }
}

# The root's cluster name is "eks-<region short>-<environment>-<project>" while it fits the 33
# characters the module allows, and a cut of it with a digest when it does not (locals.tf). No name
# that fits may change: renaming the cluster replaces it, and every role and policy named after it.
# The expected digests are literals computed outside tofu.

# 33 characters, the longest that fits: used as it is, and so is every role built on it.
run "a_33_character_root_cluster_name_is_unchanged" {
  command = plan

  variables {
    provision_eks = true
    project_name  = "alethia-nl2345"
  }

  assert {
    condition = alltrue([
      output.eks_cluster_name == "eks-ue1-production-alethia-nl2345",
      module.irsa_fluentbit_cloudwatch[0].iam_role_name == "irsa-fluentbit-cloudwatch-eks-ue1-production-alethia-nl2345",
      module.irsa_karpenter[0].iam_role_name == "KarpenterIRSA-eks-ue1-production-alethia-nl2345",
    ])
    error_message = "A 33-character cluster name and the roles named after it must be used as they are. Got ${coalesce(output.eks_cluster_name, "null")}."
  }
}

# The e2e nightly's shape: environment "<run id>-<attempt>", 32 characters in all. Unchanged.
run "the_e2e_nightly_cluster_name_is_unchanged" {
  command = plan

  variables {
    provision_eks = true
    environment   = "30790581805-1"
  }

  assert {
    condition     = output.eks_cluster_name == "eks-ue1-30790581805-1-alethia-nl"
    error_message = "The e2e nightly's cluster name must be used as it is. Got ${coalesce(output.eks_cluster_name, "null")}."
  }
}

# 34 characters: cut to 25, "-" and 7 hex characters of the full name's sha256. It used to be refused
# by the module, so no cluster has this name.
run "a_34_character_root_cluster_name_is_shortened" {
  command = plan

  variables {
    provision_eks = true
    project_name  = "alethia-nl23456"
  }

  assert {
    condition     = output.eks_cluster_name == "eks-ue1-production-alethi-6a687e1"
    error_message = "A 34-character cluster name is shortened to 33. Got ${coalesce(output.eks_cluster_name, "null")}."
  }
}

# The longest inputs, a 63-character project name and a 40-character environment: the cluster and
# every role named after it fit, and the subnet tags name the cluster as it is created.
run "the_longest_inputs_name_a_cluster_that_fits" {
  command = plan

  variables {
    provision_eks = true
    project_name  = "a-long-project-name-that-is-exactly-sixty-three-characters-long"
    environment   = "an-environment-name-of-forty-characters1"
  }

  assert {
    condition = alltrue([
      output.eks_cluster_name == "eks-ue1-an-environment-na-5492bf9",
      local.eks_name == "eks-ue1-an-environment-na-5492bf9",
      module.irsa_fluentbit_cloudwatch[0].iam_role_name == "irsa-fluentbit-cloudwatch-eks-ue1-an-environment-na-5492bf9",
      module.irsa_karpenter[0].iam_role_name == "KarpenterIRSA-eks-ue1-an-environment-na-5492bf9",
    ])
    error_message = "The longest inputs must give the 33-character cluster name and roles built on it. Got ${coalesce(output.eks_cluster_name, "null")}."
  }

  assert {
    condition = alltrue([
      for role in ["irsa-fluentbit-cloudwatch-", "KarpenterIRSA-", "rds-iam-auth-", "ecr-build-", "helm-repo-pull-", "ecr-pull-xacct-", "aws-load-balancer-controller-"] :
      length("${role}${output.eks_cluster_name}") <= 64
    ])
    error_message = "Every role named after the cluster must fit IAM's 64 characters."
  }
}

# Without a cluster, the name is read only by the subnet tags, which keep the full name: a long-named
# cluster-less stack plans no change.
run "without_a_cluster_the_name_stays_full" {
  command = plan

  variables {
    provision_eks = false
    project_name  = "a-long-project-name-that-is-exactly-sixty-three-characters-long"
    environment   = "an-environment-name-of-forty-characters1"
  }

  assert {
    condition     = local.eks_name == "eks-ue1-an-environment-name-of-forty-characters1-a-long-project-name-that-is-exactly-sixty-three-characters-long"
    error_message = "Without a cluster the subnet tags must keep the full name. Got ${local.eks_name}."
  }
}

# With allow_long_names = false the roles are named by a prefix IAM caps at 38 characters. A short
# cluster name, as such a cluster was created with, plans; a longer one is refused by the module with
# the prefixes named, where the provider refused it before.
run "role_prefixes_that_fit_plan" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    eks_cluster_name         = "eks-ue1-prod-demo"
    allow_long_names         = false
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:x-*"]
  }

  assert {
    condition     = module.eks.cluster_name == "eks-ue1-prod-demo"
    error_message = "A cluster whose role name prefixes fit 38 characters must plan with allow_long_names = false."
  }
}

run "role_prefixes_over_38_are_refused" {
  command = plan

  module {
    source = "./modules/eks"
  }

  variables {
    eks_cluster_name         = "eks-ue1-production-a-33-character"
    allow_long_names         = false
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0"]
    control_plane_subnet_ids = ["subnet-0123456789abcdef3"]
    secrets_kms_key_arns     = []
    secret_resource_arns     = ["arn:aws:secretsmanager:us-east-1:270587882865:secret:x-*"]
  }

  expect_failures = [var.allow_long_names]
}

# The root refuses a support type EKS does not have, before anything reaches the cluster module.
run "an_unknown_eks_support_type_is_refused" {
  command = plan

  variables {
    eks_support_type = "LTS"
  }

  expect_failures = [var.eks_support_type]
}

# The root's default is the standard-support policy, so a template run directly never opts into
# extended support either.
run "the_root_default_eks_support_type_is_standard" {
  command = plan

  assert {
    condition     = var.eks_support_type == "STANDARD"
    error_message = "The root default for eks_support_type must be STANDARD."
  }
}
