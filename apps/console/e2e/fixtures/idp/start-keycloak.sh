#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Starts the SSO e2e identity provider (EDN-E2, #6938): Keycloak in a container, with the realm in
# keycloak-realm.json imported, served on http://localhost:8080 (metadata, read by the test process)
# and https://localhost:8443 (the browser's sign-in, behind a throwaway self-signed certificate).
#
# https because the console's SAML form takes only an https single sign-on URL, and an OIDC issuer
# must be https too, as both should be for a real IdP. The certificate is generated here, per run, and never committed. Keycloak generates the
# realm's SAML signing key itself at import, so no private key of any kind lives in the repository.
#
# Exits 0 once the realm answers on both ports; non-zero, with the container's log, if it does not
# within three minutes. Used by .github/workflows/e2e-sso.yml.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="${KEYCLOAK_IMAGE:-quay.io/keycloak/keycloak:26.0.7}"
name="${KEYCLOAK_CONTAINER:-alethia-sso-e2e-keycloak}"
realm_url_http="http://localhost:8080/realms/alethia-e2e/protocol/saml/descriptor"
realm_url_https="https://localhost:8443/realms/alethia-e2e/.well-known/openid-configuration"

# SSO_E2E_TLS_DIR keeps the certificate where the workflow can hand it to the console's Node process
# (NODE_EXTRA_CA_CERTS=$SSO_E2E_TLS_DIR/tls.crt): the OIDC spec's server-side fetches to the IdP then
# verify TLS against it rather than skipping verification (#9008). Unset, a temporary directory.
tls="${SSO_E2E_TLS_DIR:-$(mktemp -d)}"
mkdir -p "$tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
	-subj "/CN=localhost" \
	-addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
	-keyout "$tls/tls.key" -out "$tls/tls.crt" >/dev/null 2>&1
# The container runs as uid 1000, not as the runner's user. A key for a two-day localhost
# certificate on a disposable runner needs no tighter mode than the container can read.
chmod 0755 "$tls"
chmod 0644 "$tls/tls.key" "$tls/tls.crt"

docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" \
	-p 8080:8080 -p 8443:8443 \
	-v "$here/keycloak-realm.json:/opt/keycloak/data/import/alethia-e2e-realm.json:ro" \
	-v "$tls:/opt/keycloak/conf/tls:ro" \
	"$image" start-dev --import-realm \
	--https-certificate-file=/opt/keycloak/conf/tls/tls.crt \
	--https-certificate-key-file=/opt/keycloak/conf/tls/tls.key >/dev/null

for _ in $(seq 1 90); do
	if curl -fsS "$realm_url_http" >/dev/null 2>&1 && curl --cacert "$tls/tls.crt" -fsS "$realm_url_https" >/dev/null 2>&1; then
		echo "Keycloak is up: realm alethia-e2e on :8080 and :8443"
		exit 0
	fi
	sleep 2
done

echo "::error::Keycloak did not serve the alethia-e2e realm within 180 s" >&2
docker logs "$name" 2>&1 | tail -n 200 >&2
exit 1
