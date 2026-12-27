# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Managed node groups: eks_workers, and one group per entry of extra_node_groups. Every group is the
# shared defaults, then the shared isolation settings, then its own settings.

locals {
  # Shared by every group, and exported as managed_node_group_defaults.
  node_group_defaults = {
    ami_type                     = var.eks_ami_type
    instance_types               = var.eks_instance_types
    disk_size                    = var.eks_disk_size
    iam_role_attach_cni_policy   = true
    iam_role_additional_policies = var.eks_node_additional_policies

    block_device_mappings = {
      xvda = {
        device_name = "/dev/xvda"
        ebs = {
          volume_size           = var.eks_disk_size
          volume_type           = var.eks_volume_type
          iops                  = var.eks_volume_iops
          throughput            = 150
          encrypted             = true
          delete_on_termination = true
        }
      }
    }

    # Detailed monitoring on, and the AMI release EKS chose at creation kept: the cluster module's
    # defaults for these differ, and either difference would roll every node of an existing group.
    enable_monitoring              = true
    use_latest_ami_release_version = false

    # No per-group security group: every group uses the shared node security group.
    create_security_group = false
  }

  # Isolation every group carries. IMDSv2 is required with a hop limit of 1, so a pod on the pod
  # network cannot reach the node's instance credentials.
  node_group_isolation = {
    iam_role_use_name_prefix = !var.allow_long_names
    ebs_optimized            = true
    metadata_options = {
      http_endpoint               = "enabled"
      http_tokens                 = "required"
      http_put_response_hop_limit = 1
      instance_metadata_tags      = "disabled"
    }
    subnet_ids = var.subnet_ids
  }

  managed_node_groups = merge(
    {
      eks_workers = merge(local.node_group_defaults, local.node_group_isolation, {
        name          = "${var.eks_cluster_name}-ng"
        min_size      = var.eks_ng_min_size
        max_size      = var.eks_ng_max_size
        desired_size  = var.eks_ng_desired_size
        capacity_type = var.eks_ng_capacity_type
        # Null, not an empty map, when no label is set: an existing group then plans no change.
        labels = length(var.node_labels) > 0 ? var.node_labels : null
      })
    },
    {
      for key, group in var.extra_node_groups : key => merge(local.node_group_defaults, local.node_group_isolation, {
        name = group.name
        # Named after the group, not its key: a short key would give a launch template name prefix
        # under the 3 characters EC2 requires.
        launch_template_name = group.name
        instance_types       = group.instance_types
        ami_type             = group.ami_type
        capacity_type        = group.capacity_type
        min_size             = group.min_size
        max_size             = group.max_size
        desired_size         = group.desired_size
        labels               = group.labels
        taints               = group.taints
      })
    },
  )
}
