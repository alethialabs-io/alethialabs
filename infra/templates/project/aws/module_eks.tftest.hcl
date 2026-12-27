# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/eks that the existing suites do not cover.
#
# node_groups.tftest.hcl and nodepool_contract.tftest.hcl pin the managed node groups;
# checks_cluster_optional.tftest.hcl pins that the cluster is optional; checks_irsa_subjects.tftest.hcl
# pins the ServiceAccounts trusted by the IRSA roles in the ROOT's irsa.tf. This file pins the
# module's own half: the names of the five IRSA roles in modules/eks/irsa.tf and the
# ServiceAccounts each one trusts, the four policies it writes, the EBS CSI add-on, the cluster-admin
# access entries, the no-admin guard, and the root outputs that read the module.
#
# The cluster is created inside an upstream module, and a test can read a module's outputs but not
# its resources. So the cluster's name, role name and log group name are asserted (upstream
# outputs); endpoint access, the authentication mode, secrets encryption and the add-on list are
# inputs to that module and are not reachable here.
#
# The trust documents are rendered inside the upstream IRSA module by an `aws_iam_policy_document`
# data source, which returns the mock's JSON. So the trusted ServiceAccounts are pinned the way
# checks_irsa_subjects.tftest.hcl pins the root's: by reading modules/eks/irsa.tf as source. That
# reads literal lists only; a subject arriving through a variable or local would not be seen, and
# today there is none.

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
    condition     = toset(keys(local.merged_access_entries)) == toset(["alice", "bob"])
    error_message = "Each cluster admin becomes one access entry, keyed by username."
  }

  assert {
    condition = alltrue([
      local.merged_access_entries["alice"].principal_arn == "arn:aws:iam::270587882865:user/alice",
      local.merged_access_entries["bob"].principal_arn == "arn:aws:iam::270587882865:user/users/bob",
    ])
    error_message = "An admin's principal is the IAM user at '<path><username>' in the caller's account; the path defaults to /users/."
  }

  assert {
    condition = alltrue([
      for entry in values(local.merged_access_entries) :
      entry.type == "STANDARD" &&
      entry.policy_associations.admin.policy_arn == "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy" &&
      entry.policy_associations.admin.access_scope.type == "cluster"
    ])
    error_message = "A cluster admin gets the cluster-admin access policy at cluster scope."
  }
}

# The ServiceAccounts each of the module's IRSA roles trusts, read from source. See the header for
# why a plan cannot show them.
run "every_irsa_role_in_the_module_names_its_exact_service_accounts" {
  command = plan

  variables {
    provision_eks = false
  }

  assert {
    condition = jsonencode({
      for m in regexall("(?s)module \"([a-z_-]+)\" \\{.*?namespace_service_accounts\\s*=\\s*\\[([^\\]]*)\\]", file("${path.module}/modules/eks/irsa.tf")) :
      m[0] => sort(flatten(regexall("\"([^\"]+)\"", m[1])))
      }) == jsonencode({
      "vpc_cni_irsa"                                          = ["kube-system:aws-node"]
      "irsa-ebs-csi"                                          = ["kube-system:ebs-csi-controller-sa"]
      "iam_assumable_role_admin_secrets_operator"             = ["external-secrets-operator:external-secrets-operator-sa"]
      "iam_assumable_role_external_dns"                       = ["cert-manager:cert-manager", "external-dns:addon-external-dns", "external-dns:external-dns-sa"]
      "iam_assumable_role_admin_aws_load_balancer_controller" = ["kube-system:aws-load-balancer-controller-sa"]
    })
    error_message = "modules/eks/irsa.tf must trust exactly these namespace:serviceaccount pairs, per role."
  }

  assert {
    condition     = length(regexall("namespace_service_accounts", file("${path.module}/modules/eks/irsa.tf"))) == 5
    error_message = "modules/eks/irsa.tf holds five subject lists, one per role. A sixth would not be covered by the map above."
  }

  assert {
    condition     = length(regexall("(?m)^\\s*assume_role_condition_test\\s*=", file("${path.module}/modules/eks/irsa.tf"))) == 0
    error_message = "No role may set assume_role_condition_test: unset, the upstream module matches subjects with StringEquals, and StringLike would turn a subject into a pattern."
  }

  assert {
    condition     = length(regexall("(?m)^\\s*resource\\s+\"aws_iam_role\"", file("${path.module}/modules/eks/irsa.tf"))) == 0
    error_message = "modules/eks/irsa.tf may hold no hand-written aws_iam_role; a role built that way has a trust this run does not read."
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
    secrets_kms_key_arns     = ["*"]
    secret_resource_arns     = []
  }

  assert {
    condition     = jsondecode(aws_iam_policy.external_dns.policy).Statement[0].Resource == "arn:aws:route53:::hostedzone/00000000"
    error_message = "With no zone id the record-change statement must name a placeholder zone, never '*'."
  }

  assert {
    condition     = length(local.merged_access_entries) == 0
    error_message = "With no cluster admins and no access entries the module adds none; the apply identity is the cluster's admin."
  }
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
    secrets_kms_key_arns     = ["*"]
    secret_resource_arns     = []
    enable_creator_admin     = false
  }

  expect_failures = [terraform_data.cluster_access_guard]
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
