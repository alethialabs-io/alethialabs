#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# How the deploy jobs reach the box over ssh: through the Cloudflare Tunnel the box already runs, or
# directly to its address. Sourced by scripts/ci/deploy-console-assemble-env.sh and
# scripts/ci/deploy-console-rollback.sh; `--self-test` runs it hermetically.
#
#   source scripts/ci/deploy-ssh-route.sh
#   deploy_ssh_route "$vault_json"      # sets DEPLOY_SSH_TARGET; ssh/scp to root@$DEPLOY_SSH_TARGET
#
# THE TUNNEL ROUTE. When the vault holds DEPLOY_SSH_TUNNEL_HOST, the target is that hostname and an
# ~/.ssh/config block sends it through `cloudflared access ssh`, which opens the stream at
# Cloudflare's edge with an Access service token (DEPLOY_SSH_ACCESS_CLIENT_ID / _SECRET, from the
# same vault). The token reaches cloudflared through the environment (TUNNEL_SERVICE_TOKEN_ID /
# TUNNEL_SERVICE_TOKEN_SECRET), never through an argument or a log line. The deploy SSH key is still
# required on top of it. cloudflared is a pinned release, checked against its sha256 before use.
#
# THE DIRECT ROUTE. DEPLOY_HOST, as before. It is the fallback while the tunnel route is new: set the
# repository variable DEPLOY_SSH_TRANSPORT=direct to force it. `tunnel` forces the tunnel (and fails
# if the vault cannot supply it); empty picks the tunnel when the vault has it, else direct.
#
# Nothing here prints a hostname or a token: the route is logged as `tunnel` or `direct` only.
# Never run this under `set -x`.

CLOUDFLARED_VERSION="2026.11.1"
CLOUDFLARED_SHA256="97bb3b02d23a5980fc9c15a1a270e692da1923f103f920d5b16d4931d5ab55e7" # cloudflared-linux-amd64

# A hostname that is safe to write into an ssh config `Host` line: labels of [A-Za-z0-9-], dots.
deploy_ssh_valid_host() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; }

# Download the pinned cloudflared once and verify it. Prints the binary's path. CLOUDFLARED_BIN, when
# set, is used as is (the self-test's stub).
deploy_ssh_cloudflared() {
  if [ -n "${CLOUDFLARED_BIN:-}" ]; then printf '%s\n' "$CLOUDFLARED_BIN"; return 0; fi
  local dir="${RUNNER_TEMP:-$HOME}/cloudflared-${CLOUDFLARED_VERSION}"
  local bin="$dir/cloudflared"
  if [ ! -x "$bin" ]; then
    mkdir -p "$dir"
    curl -fsSL --retry 3 -o "$bin.download" \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64" || {
      echo "::error::could not download cloudflared ${CLOUDFLARED_VERSION}" >&2; return 1; }
    if ! printf '%s  %s\n' "$CLOUDFLARED_SHA256" "$bin.download" | sha256sum -c - >/dev/null 2>&1; then
      rm -f "$bin.download"
      echo "::error::cloudflared ${CLOUDFLARED_VERSION} does not match its pinned sha256" >&2
      return 1
    fi
    chmod 755 "$bin.download" && mv "$bin.download" "$bin"
  fi
  printf '%s\n' "$bin"
}

# Pick the route from the vault JSON in $1 and DEPLOY_SSH_TRANSPORT; set DEPLOY_SSH_TARGET.
deploy_ssh_route() {
  local json="$1" mode="${DEPLOY_SSH_TRANSPORT:-}" direct tunnel id secret bin
  direct="$(printf '%s' "$json" | jq -r '.DEPLOY_HOST // ""')"
  tunnel="$(printf '%s' "$json" | jq -r '.DEPLOY_SSH_TUNNEL_HOST // ""')"
  case "$mode" in
    direct) tunnel="" ;;
    tunnel)
      [ -n "$tunnel" ] || { echo "::error::DEPLOY_SSH_TRANSPORT=tunnel but the vault has no DEPLOY_SSH_TUNNEL_HOST" >&2; return 1; } ;;
    "") ;;
    *) echo "::error::DEPLOY_SSH_TRANSPORT must be tunnel, direct or empty" >&2; return 1 ;;
  esac

  if [ -z "$tunnel" ]; then
    [ -n "$direct" ] || { echo "::error::DEPLOY_HOST is not in the vault" >&2; return 1; }
    DEPLOY_SSH_TARGET="$direct"
    echo "deploy ssh route: direct"
    return 0
  fi

  deploy_ssh_valid_host "$tunnel" || { echo "::error::DEPLOY_SSH_TUNNEL_HOST is not a hostname" >&2; return 1; }
  id="$(printf '%s' "$json" | jq -r '.DEPLOY_SSH_ACCESS_CLIENT_ID // ""')"
  secret="$(printf '%s' "$json" | jq -r '.DEPLOY_SSH_ACCESS_CLIENT_SECRET // ""')"
  [ -n "$id" ] && [ -n "$secret" ] || {
    echo "::error::the tunnel route needs DEPLOY_SSH_ACCESS_CLIENT_ID and DEPLOY_SSH_ACCESS_CLIENT_SECRET in the vault" >&2
    return 1
  }
  bin="$(deploy_ssh_cloudflared)" || return 1
  export TUNNEL_SERVICE_TOKEN_ID="$id" TUNNEL_SERVICE_TOKEN_SECRET="$secret"
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  {
    printf 'Host %s\n' "$tunnel"
    printf '  ProxyCommand %s access ssh --hostname %%h\n' "$bin"
  } >> "$HOME/.ssh/config"
  chmod 600 "$HOME/.ssh/config"
  # shellcheck disable=SC2034 # read by the sourcing script
  DEPLOY_SSH_TARGET="$tunnel"
  echo "deploy ssh route: tunnel"
}

self_test() {
  set -u
  local t failed=0
  t="$(mktemp -d)"
  trap 'rm -rf "$t"' RETURN
  check() { # name expected-status expected-target expect-config(yes|no) json [mode]
    local name="$1" want="$2" want_target="$3" want_cfg="$4" json="$5" mode="${6:-}" got target cfg
    rm -rf "${t:?}/home"; mkdir -p "$t/home"
    target="$(HOME="$t/home" CLOUDFLARED_BIN=/stub/cloudflared DEPLOY_SSH_TRANSPORT="$mode" \
      bash -c 'source "$1"; deploy_ssh_route "$2" >/dev/null 2>&1 || exit $?; printf "%s|%s|%s" "$DEPLOY_SSH_TARGET" "${TUNNEL_SERVICE_TOKEN_ID:-}" "${TUNNEL_SERVICE_TOKEN_SECRET:-}"' _ "$0" "$json")"
    got=$?
    cfg=no; [ -f "$t/home/.ssh/config" ] && cfg=yes
    if [ "$got" != "$want" ] || { [ "$want" = 0 ] && [ "${target%%|*}" != "$want_target" ]; } || [ "$cfg" != "$want_cfg" ]; then
      echo "FAIL: $name (status $got, target '${target%%|*}', config $cfg)" >&2; failed=$((failed + 1))
    else
      echo "ok: $name"
    fi
  }
  local full='{"DEPLOY_HOST":"203.0.113.7","DEPLOY_SSH_TUNNEL_HOST":"ssh.example.com","DEPLOY_SSH_ACCESS_CLIENT_ID":"id.access","DEPLOY_SSH_ACCESS_CLIENT_SECRET":"s3cr3t-value"}'
  check "vault without tunnel keys -> direct" 0 203.0.113.7 no '{"DEPLOY_HOST":"203.0.113.7"}'
  check "vault with tunnel keys -> tunnel" 0 ssh.example.com yes "$full"
  check "DEPLOY_SSH_TRANSPORT=direct forces direct" 0 203.0.113.7 no "$full" direct
  check "DEPLOY_SSH_TRANSPORT=tunnel forces tunnel" 0 ssh.example.com yes "$full" tunnel
  check "forced tunnel without the vault key refuses" 1 "" no '{"DEPLOY_HOST":"203.0.113.7"}' tunnel
  check "an unknown transport refuses" 1 "" no "$full" sideways
  check "no host at all refuses" 1 "" no '{}'
  check "tunnel without the token refuses" 1 "" no '{"DEPLOY_HOST":"203.0.113.7","DEPLOY_SSH_TUNNEL_HOST":"ssh.example.com"}'
  check "an ssh option cannot ride in as the tunnel host" 1 "" no \
    '{"DEPLOY_SSH_TUNNEL_HOST":"x\n  ProxyCommand evil","DEPLOY_SSH_ACCESS_CLIENT_ID":"i","DEPLOY_SSH_ACCESS_CLIENT_SECRET":"s"}'

  # The token reaches the environment, the config names the stub and the host, and nothing printed
  # carries the token or the hostname.
  rm -rf "${t:?}/home"; mkdir -p "$t/home"
  local out env
  out="$(HOME="$t/home" CLOUDFLARED_BIN=/stub/cloudflared bash -c 'source "$1"; deploy_ssh_route "$2"' _ "$0" "$full" 2>&1)"
  env="$(HOME="$t/home" CLOUDFLARED_BIN=/stub/cloudflared bash -c 'source "$1"; deploy_ssh_route "$2" >/dev/null; printf "%s %s" "$TUNNEL_SERVICE_TOKEN_ID" "$TUNNEL_SERVICE_TOKEN_SECRET"' _ "$0" "$full")"
  if [ "$env" != "id.access s3cr3t-value" ]; then echo "FAIL: token not exported" >&2; failed=$((failed + 1)); else echo "ok: token exported"; fi
  if printf '%s' "$out" | grep -q -e s3cr3t-value -e id.access -e ssh.example.com; then
    echo "FAIL: output carries the token or the hostname" >&2; failed=$((failed + 1))
  else echo "ok: output names only the route"; fi
  if ! grep -qx 'Host ssh.example.com' "$t/home/.ssh/config" ||
    ! grep -qx '  ProxyCommand /stub/cloudflared access ssh --hostname %h' "$t/home/.ssh/config"; then
    echo "FAIL: ssh config block" >&2; failed=$((failed + 1))
  else echo "ok: ssh config block"; fi

  if [ "$failed" -ne 0 ]; then echo "deploy-ssh-route self-test: $failed check(s) failed" >&2; return 1; fi
  echo "deploy-ssh-route self-test: all checks passed"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    --self-test) self_test ;;
    *) echo "usage: source $0 (then deploy_ssh_route \"\$json\"), or $0 --self-test" >&2; exit 2 ;;
  esac
fi
