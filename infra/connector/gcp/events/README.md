# Cloud event forwarder: not supported yet

Not supported yet. Do not deploy anything in this directory.

This is an unfinished forwarder that would send inventory change events from your cloud to Alethia.
The Alethia endpoint it posts to answers `410 Gone` until each forwarder can authenticate as exactly one
connection. Until then, the hourly inventory sweep keeps the inventory up to date, and you need nothing
from this directory. The connector module in the parent directory does not include it.
