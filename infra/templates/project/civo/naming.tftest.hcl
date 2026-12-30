# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Names derived from project_name and environment (cluster.tf, buckets.tf), proven against mocked
# providers (no credentials, nothing created).
#
# A name that fits is left BYTE-IDENTICAL: renaming the cluster, its network or a bucket replaces it.
# Only a name over 63 characters, which could not be applied, takes the shortened form. The expected
# digests are literals, computed outside tofu, so a broken derivation cannot agree with itself.

mock_provider "civo" {
  mock_resource "civo_network" {
    defaults = { id = "11111111-1111-4111-8111-111111111111" }
  }
  mock_resource "civo_firewall" {
    defaults = { id = "22222222-2222-4222-8222-222222222222" }
  }
  mock_resource "civo_object_store_credential" {
    defaults = { id = "33333333-3333-4333-8333-333333333333", access_key_id = "AKMOCK" }
  }
  mock_resource "civo_kubernetes_cluster" {
    defaults = { id = "44444444-4444-4444-8444-444444444444" }
  }
}

variables {
  project_name = "demo"
  environment  = "dev"
  buckets      = [{ name = "assets" }]
}

# Today's shape, the one the floor proof applied: every name is exactly what it was.
run "names_that_fit_are_unchanged" {
  command = plan

  assert {
    condition = alltrue([
      civo_kubernetes_cluster.this.name == "demo-dev",
      civo_kubernetes_cluster.this.pools[0].label == "demo-dev-default",
      civo_kubernetes_cluster.this.pools[0].labels["cluster"] == "demo-dev",
      civo_network.this[0].label == "demo-dev",
      civo_firewall.this.name == "demo-dev",
      civo_object_store_credential.this[0].name == "demo-dev-objects",
      civo_object_store.bucket["assets"].name == "demo-dev-assets",
    ])
    error_message = "A name that fits must keep the form <project>-<environment>[-<suffix>]."
  }
}

# A cluster name of exactly 63 characters is the longest that fits; it and every name built on it
# are unchanged, except the bucket and credential names, which would pass 63.
run "a_63_character_cluster_name_is_unchanged" {
  command = plan

  variables {
    project_name = "a-project-name-of-forty-two-characters-abc"
    environment  = "an-environment-of-20"
  }

  assert {
    condition = alltrue([
      length("a-project-name-of-forty-two-characters-abc-an-environment-of-20") == 63,
      civo_kubernetes_cluster.this.name == "a-project-name-of-forty-two-characters-abc-an-environment-of-20",
      civo_kubernetes_cluster.this.pools[0].labels["cluster"] == "a-project-name-of-forty-two-characters-abc-an-environment-of-20",
      civo_firewall.this.name == "a-project-name-of-forty-two-characters-abc-an-environment-of-20",
    ])
    error_message = "A 63-character cluster name must be used as it is."
  }

  assert {
    condition = (
      civo_object_store.bucket["assets"].name == "a-project-name-of-forty-two-characters-abc-an-environme-972c2a6" &&
      length(civo_object_store.bucket["assets"].name) == 63
    )
    error_message = "A bucket name over 63 characters is cut to 55 and given a 7-character digest. Got ${civo_object_store.bucket["assets"].name}."
  }

  assert {
    condition     = civo_object_store_credential.this[0].name == "a-project-name-of-forty-two-characters-abc-an-environme-1d69bcd"
    error_message = "A credential name over 63 characters is cut to 55 and given a 7-character digest. Got ${civo_object_store_credential.this[0].name}."
  }
}

# A credential name of exactly 63 characters fits the provider's limit and is used as it is.
run "a_63_character_credential_name_is_unchanged" {
  command = plan

  variables {
    project_name = "a-project-name-of-thirty-four-char"
    environment  = "an-environment-of-20"
  }

  assert {
    condition     = civo_object_store_credential.this[0].name == "a-project-name-of-thirty-four-char-an-environment-of-20-objects" && length(civo_object_store_credential.this[0].name) == 63
    error_message = "A 63-character credential name must be used as it is. Got ${civo_object_store_credential.this[0].name}."
  }
}

# The longest inputs: a 63-character project name and a 40-character environment.
run "the_longest_inputs_are_shortened_to_63" {
  command = plan

  variables {
    project_name = "a-long-project-name-that-is-exactly-sixty-three-characters-long"
    environment  = "an-environment-name-of-forty-characters1"
  }

  assert {
    condition = alltrue([
      civo_kubernetes_cluster.this.name == "a-long-project-name-that-is-exactly-sixty-three-charact-77ecdd7",
      civo_kubernetes_cluster.this.pools[0].labels["cluster"] == civo_kubernetes_cluster.this.name,
      civo_network.this[0].label == civo_kubernetes_cluster.this.name,
      civo_firewall.this.name == civo_kubernetes_cluster.this.name,
      output.civo_cluster_name == civo_kubernetes_cluster.this.name,
      length(civo_kubernetes_cluster.this.name) == 63,
    ])
    error_message = "A cluster name over 63 characters is cut to 55 and given a 7-character digest, and every use of it follows. Got ${civo_kubernetes_cluster.this.name}."
  }

  assert {
    condition     = civo_object_store.bucket["assets"].name == "a-long-project-name-that-is-exactly-sixty-three-charact-6dd93d1"
    error_message = "The bucket name is built on the shortened cluster name and shortened again. Got ${civo_object_store.bucket["assets"].name}."
  }

  assert {
    condition     = civo_object_store_credential.this[0].name == "a-long-project-name-that-is-exactly-sixty-three-charact-a496272"
    error_message = "The credential name is built on the shortened cluster name and shortened again. Got ${civo_object_store_credential.this[0].name}."
  }
}

# Two environments that share the first 55 characters must not get one name.
run "two_long_environments_do_not_collide" {
  command = plan

  variables {
    project_name = "a-long-project-name-that-is-exactly-sixty-three-characters-long"
    environment  = "an-environment-name-of-forty-characters2"
  }

  assert {
    condition     = civo_kubernetes_cluster.this.name != "a-long-project-name-that-is-exactly-sixty-three-charact-77ecdd7" && startswith(civo_kubernetes_cluster.this.name, "a-long-project-name-that-is-exactly-sixty-three-charact-")
    error_message = "The digest is of the full name, so a different environment gives a different cluster name. Got ${civo_kubernetes_cluster.this.name}."
  }
}
