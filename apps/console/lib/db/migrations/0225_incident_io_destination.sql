-- incident.io as an alert destination (alerts P3-1): an HTTP alert source that is told when an alert
-- fires and when it resolves, deduplicated by the alert's id (lib/alerts/channels/incidentio.ts).
ALTER TYPE "public"."alert_channel_type" ADD VALUE 'incident_io';