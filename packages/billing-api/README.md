# `@alethia/billing-api`

This Apache-2.0-licensed package defines the port between the AGPL Community
application and an optional hosted package that issues invoice documents (on
Alethia's own hosted instance, the Bulgarian фактура). It contains types and the
version handshake only: no issuing logic, no numbering series and no legal facts.
The full Apache 2.0 text is at
[`LICENSES/Apache-2.0.txt`](../../LICENSES/Apache-2.0.txt).

The Community application exposes the port through
`apps/console/lib/billing/invoice-documents.ts`. When no hosted package has
registered an implementation, it answers with the community default: no document
is issued here, and the customer is shown the payment provider's own invoice.

## Versions

`HOSTED_CORE_VERSION` is the shape of `HostedCore` described here (2).
`SUPPORTED_HOSTED_CORE_VERSIONS` lists every version core can serve; each one's
object is a superset of the one before. Core reads the version a package was
built for (its `BUILT_FOR_CORE_VERSION` export), and offers it that version when
it is supported (`negotiateHostedCoreVersion`), so a package built for the
previous version keeps registering for one release after core moves on.
