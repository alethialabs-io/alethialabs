# The release-email subscriber list, kept by SES itself.
#
# SES holds who is subscribed, per topic, and handles unsubscribing: a SendEmail that names this list
# and topic in ListManagementOptions gets a List-Unsubscribe header (one click, RFC 8058) and fills
# {{amazonSESUnsubscribeUrl}} in the body, and a recipient who uses it is marked OPT_OUT here. So
# nothing else stores subscribers, and an unsubscribe is honoured even if every app is down.
#
# Who writes it: the marketing site adds a contact after the double opt-in link is followed; the
# console's "Release emails" switch sets the signed-in user's own contact; the web repo's
# release-email workflow only lists OPT_IN contacts and sends. All three use alethia-ses-sender
# (sender.tf), which may manage contacts in this list and nothing else.
#
# default_subscription_status is OPT_OUT: a contact that exists for any other reason never receives
# a release email unless it opted in to this topic.

resource "aws_sesv2_contact_list" "main" {
  contact_list_name = local.contact_list_name
  description       = "People who asked for Alethia emails. Subscription is per topic."

  topic {
    topic_name                  = local.releases_topic
    display_name                = "Alethia releases"
    description                 = "One email when a new Alethia release ships."
    default_subscription_status = "OPT_OUT"
  }
}
