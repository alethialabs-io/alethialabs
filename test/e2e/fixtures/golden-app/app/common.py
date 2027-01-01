# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""Shared clients for the golden app: Postgres, Redis and the bucket.

The golden app is the fixture the R-GOLDEN proof run deploys through the product
(test/e2e/golden.go). Every process reads its connections from the environment the
platform injects, and nothing else:

  Postgres  DATABASE_URL, or the libpq variables (PGHOST, PGUSER, PGPASSWORD, PGDATABASE, ...)
  Redis     REDIS_URL (redis:// or rediss://)
  Bucket    S3_BUCKET (+ S3_ENDPOINT for an S3-compatible store such as Hetzner Object Storage),
            credentials from the default AWS chain (IRSA on EKS);
            or AZURE_STORAGE_ACCOUNT + AZURE_STORAGE_CONTAINER, credentials from
            DefaultAzureCredential (workload identity on AKS)
  Commit    GIT_COMMIT, the commit the image was built from
  Secret    GOLDEN_SECRET, a secret environment variable; only its SHA-256 is ever printed

No value read here is logged. A failure names the store and the exception type only.
"""

import hashlib
import os
import uuid

import psycopg
import redis

SCHEMA_VERSION = 1


def commit() -> str:
    """Return the commit the running image was built from, or 'unknown'."""
    return os.environ.get("GIT_COMMIT", "unknown")


def secret_sha256() -> str | None:
    """Return the SHA-256 of GOLDEN_SECRET, never the value, or None when it is unset."""
    value = os.environ.get("GOLDEN_SECRET")
    if not value:
        return None
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def pg_connect() -> psycopg.Connection:
    """Open a Postgres connection from DATABASE_URL, or from the libpq variables when it is unset."""
    url = os.environ.get("DATABASE_URL", "")
    return psycopg.connect(url, connect_timeout=5, autocommit=True)


def redis_client() -> redis.Redis:
    """Return a Redis client for REDIS_URL."""
    return redis.Redis.from_url(os.environ["REDIS_URL"], socket_timeout=5, socket_connect_timeout=5)


class Bucket:
    """Put, get and delete small objects in the bound bucket, on S3 or on Azure Blob storage."""

    def __init__(self) -> None:
        """Pick the backend from the environment: Azure when AZURE_STORAGE_ACCOUNT is set, else S3."""
        account = os.environ.get("AZURE_STORAGE_ACCOUNT")
        if account:
            from azure.identity import DefaultAzureCredential
            from azure.storage.blob import BlobServiceClient

            service = BlobServiceClient(
                account_url=f"https://{account}.blob.core.windows.net",
                credential=DefaultAzureCredential(),
            )
            self._azure = service.get_container_client(os.environ["AZURE_STORAGE_CONTAINER"])
            self._s3 = None
        else:
            import boto3

            endpoint = os.environ.get("S3_ENDPOINT") or None
            self._s3 = boto3.client("s3", endpoint_url=endpoint)
            self._bucket = os.environ["S3_BUCKET"]
            self._azure = None

    def put(self, key: str, body: bytes) -> None:
        """Write one object."""
        if self._azure is not None:
            self._azure.upload_blob(key, body, overwrite=True)
        else:
            self._s3.put_object(Bucket=self._bucket, Key=key, Body=body)

    def get(self, key: str) -> bytes:
        """Read one object back."""
        if self._azure is not None:
            return self._azure.download_blob(key).readall()
        return self._s3.get_object(Bucket=self._bucket, Key=key)["Body"].read()

    def delete(self, key: str) -> None:
        """Delete one object."""
        if self._azure is not None:
            self._azure.delete_blob(key)
        else:
            self._s3.delete_object(Bucket=self._bucket, Key=key)


def new_token() -> str:
    """Return a random token used to prove a round trip wrote what it read."""
    return uuid.uuid4().hex
