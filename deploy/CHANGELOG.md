# Changelog

## 1.0.0-alpha.4 (2026-12-04)


### Features

* **auth:** drop the plaintext read path for linked-account OAuth tokens ([#8236](https://github.com/alethialabs-io/alethialabs/issues/8236)) ([b9cd82b](https://github.com/alethialabs-io/alethialabs/commit/b9cd82bd073af3fd41d5e621e90d62bacd7c47af)), closes [#7278](https://github.com/alethialabs-io/alethialabs/issues/7278)
* **console:** Release emails switch in the account dialog (opt-in, SES contact list) ([#8570](https://github.com/alethialabs-io/alethialabs/issues/8570)) ([e77d9b7](https://github.com/alethialabs-io/alethialabs/commit/e77d9b72e93a1f144e8d60c80157900e7e092df2))
* **deploy:** carry the six inbound support mail keys from the vault to the console (MAIL-L3 [#7250](https://github.com/alethialabs-io/alethialabs/issues/7250)) ([#8643](https://github.com/alethialabs-io/alethialabs/issues/8643)) ([c1aba75](https://github.com/alethialabs-io/alethialabs/commit/c1aba752840860050592bd72e1775ac460e17771))
* **ee:** identity seams — ports, capability ids and module registry (EDN-S4) ([#8665](https://github.com/alethialabs-io/alethialabs/issues/8665)) ([8e432bd](https://github.com/alethialabs-io/alethialabs/commit/8e432bd10fb492fbc09ef198c6d5fcbf1021c179))
* **enterprise:** the contact-sales confirm route says what it confirmed; deploy wires the public form ([#8257](https://github.com/alethialabs-io/alethialabs/issues/8257)) ([#8259](https://github.com/alethialabs-io/alethialabs/issues/8259)) ([bbf5fe0](https://github.com/alethialabs-io/alethialabs/commit/bbf5fe0cb87c318dafdf4085bb5c6d194d6e017d))
* **git:** stop requesting the OAuth repo scope; OAuth fallback for repository reads until the App is installed ([#8232](https://github.com/alethialabs-io/alethialabs/issues/8232)) ([ad03f7c](https://github.com/alethialabs-io/alethialabs/commit/ad03f7c6ca9298a3ef392fbda6f9d80f799a516b))
* **release:** platform releases at one tag, with the community console image (EDN-H3) ([#8670](https://github.com/alethialabs-io/alethialabs/issues/8670)) ([99ff3ba](https://github.com/alethialabs-io/alethialabs/commit/99ff3ba07e671cf614e7599ce14373797f3d3e72))
* **selfhost:** self-hosted installs no longer run the company blog ([#7969](https://github.com/alethialabs-io/alethialabs/issues/7969)) ([#8266](https://github.com/alethialabs-io/alethialabs/issues/8266)) ([691f5e5](https://github.com/alethialabs-io/alethialabs/commit/691f5e5cfeb4c167d2302a65f29d34cfb44b14a6))


### Bug Fixes

* **billing:** the sweeper emails a late фактура; paddle-setup --simulation-traffic; document the direct-card env vars ([#8379](https://github.com/alethialabs-io/alethialabs/issues/8379)) ([49bb7fa](https://github.com/alethialabs-io/alethialabs/commit/49bb7fa3254b5b84ba3f79fd839c4cbc243e70ba))
