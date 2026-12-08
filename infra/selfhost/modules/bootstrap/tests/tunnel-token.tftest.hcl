# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# tunnel_token_source: the token stays out of the user data, and the cloudflared service fetches it
# from the cloud's secret store before every start. Run with `tofu init -backend=false && tofu test`.

variables {
  alethia_version = "1.2.3"
  domain          = "alethia.example.com"
  acme_email      = ""
  ingress_mode    = "cloudflare_tunnel"
  tunnel_token    = null
}

run "aws_ssm_keeps_the_token_out_of_user_data" {
  command = plan

  variables {
    tunnel_token_source = {
      aws_ssm = { parameter_name = "/alethia-selfhost/cloudflare-tunnel-token", region = "eu-central-1" }
    }
  }

  assert {
    condition     = !contains([for f in yamldecode(output.cloud_init).write_files : f.path], "/etc/cloudflared/alethia.env")
    error_message = "with a token source the user data must write no token file."
  }
  assert {
    condition     = strcontains(output.cloud_init, "/usr/local/sbin/alethia-tunnel-token") && strcontains(output.cloud_init, "ExecStartPre=+/usr/local/sbin/alethia-tunnel-token")
    error_message = "the fetch script must be installed and run, as root, before cloudflared starts."
  }
  assert {
    condition     = strcontains(output.cloud_init, "EnvironmentFile=-/etc/cloudflared/alethia.env")
    error_message = "the environment file must be optional, so the fetch step can run before it exists."
  }
  assert {
    condition     = strcontains(output.tunnel_token_fetch_script, "PARAMETER = \"/alethia-selfhost/cloudflare-tunnel-token\"") && strcontains(output.tunnel_token_fetch_script, "REGION = \"eu-central-1\"")
    error_message = "the fetch script must read the named parameter in the named region."
  }
  assert {
    condition     = strcontains(output.tunnel_token_fetch_script, "\"WithDecryption\": True") && strcontains(output.tunnel_token_fetch_script, "X-aws-ec2-metadata-token")
    error_message = "the fetch must decrypt the SecureString with the instance role's IMDSv2 credentials."
  }
  assert {
    condition     = strcontains(output.tunnel_token_fetch_script, "0o600")
    error_message = "the environment file must be written root-only."
  }
}

run "azure_key_vault_keeps_the_token_out_of_custom_data" {
  command = plan

  variables {
    tunnel_token_source = {
      azure_key_vault = {
        vault_name         = "alethia-kv-1a2b3c"
        secret_name        = "cloudflare-tunnel-token"
        identity_client_id = "00000000-0000-0000-0000-000000000001"
      }
    }
  }

  assert {
    condition     = !contains([for f in yamldecode(output.cloud_init).write_files : f.path], "/etc/cloudflared/alethia.env")
    error_message = "with a token source the custom data must write no token file."
  }
  assert {
    condition     = strcontains(output.tunnel_token_fetch_script, "VAULT = \"alethia-kv-1a2b3c\"") && strcontains(output.tunnel_token_fetch_script, "CLIENT_ID = \"00000000-0000-0000-0000-000000000001\"")
    error_message = "the fetch script must read the named vault with the named identity."
  }
  assert {
    condition     = strcontains(output.tunnel_token_fetch_script, "\"resource\": \"https://vault.azure.net\"")
    error_message = "the IMDS token must be for Key Vault, nothing broader."
  }
}

run "inline_token_still_works_for_clouds_without_a_store" {
  command = plan

  variables {
    tunnel_token = "mock-tunnel-token"
  }

  assert {
    condition     = strcontains(output.cloud_init, "TUNNEL_TOKEN=mock-tunnel-token") && !strcontains(output.cloud_init, "alethia-tunnel-token")
    error_message = "with no token source the token is written from the user data, and no fetch step runs."
  }
  assert {
    condition     = output.tunnel_token_fetch_script == null
    error_message = "no fetch script without a token source."
  }
}

run "token_and_source_together_are_refused" {
  command = plan

  variables {
    tunnel_token = "mock-tunnel-token"
    tunnel_token_source = {
      aws_ssm = { parameter_name = "/alethia-selfhost/cloudflare-tunnel-token", region = "eu-central-1" }
    }
  }

  expect_failures = [output.cloud_init]
}

run "source_in_direct_mode_is_refused" {
  command = plan

  variables {
    ingress_mode = "direct"
    tunnel_token_source = {
      aws_ssm = { parameter_name = "/alethia-selfhost/cloudflare-tunnel-token", region = "eu-central-1" }
    }
  }

  expect_failures = [output.cloud_init]
}

run "both_stores_at_once_are_refused" {
  command = plan

  variables {
    tunnel_token_source = {
      aws_ssm = { parameter_name = "/alethia-selfhost/cloudflare-tunnel-token", region = "eu-central-1" }
      azure_key_vault = {
        vault_name         = "alethia-kv-1a2b3c"
        secret_name        = "cloudflare-tunnel-token"
        identity_client_id = "00000000-0000-0000-0000-000000000001"
      }
    }
  }

  expect_failures = [var.tunnel_token_source]
}

run "a_quote_in_the_parameter_name_is_refused" {
  command = plan

  variables {
    tunnel_token_source = {
      aws_ssm = { parameter_name = "/x\"; import os", region = "eu-central-1" }
    }
  }

  expect_failures = [var.tunnel_token_source]
}
