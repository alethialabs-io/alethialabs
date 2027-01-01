# Changelog

## [1.0.0-alpha.14](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.13...v1.0.0-alpha.14) (2027-01-01)


### Features

* **agents:** serve /.well-known/ai-catalog.json (AI Catalog 0.9) and an optional OpenAI domain challenge ([#10568](https://github.com/alethialabs-io/alethialabs/issues/10568)) ([e939041](https://github.com/alethialabs-io/alethialabs/commit/e93904180df8c8f6c9117ac7576ecd3bcdd2bc5e))
* **verify:** check a receipt file without signing in, against published platform keys ([#10565](https://github.com/alethialabs-io/alethialabs/issues/10565)) ([8417717](https://github.com/alethialabs-io/alethialabs/commit/8417717ed492d3db5e4eb226df218776b6f5abe1))


### Bug Fixes

* **billing:** hold the paid launch until configuration opens it ([#10771](https://github.com/alethialabs-io/alethialabs/issues/10771)) ([0329ac0](https://github.com/alethialabs-io/alethialabs/commit/0329ac0b50b4d5abd6be341dada599390b65c3c8))
* **deploy:** connector auto-pairing on by default in hosted production ([#10433](https://github.com/alethialabs-io/alethialabs/issues/10433)) ([35ab9c4](https://github.com/alethialabs-io/alethialabs/commit/35ab9c4d92aebb3f816a2cba3de65c2b0b1965a9))

## [1.0.0-alpha.13](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.12...v1.0.0-alpha.13) (2026-12-25)


### Bug Fixes

* **auth:** Bitbucket links key the account on its uuid; a failed git link says why on the connectors board ([#10027](https://github.com/alethialabs-io/alethialabs/issues/10027)) ([c1e3bc3](https://github.com/alethialabs-io/alethialabs/commit/c1e3bc318a1eb54fefab1751aa937a42b430b40a))
* **auth:** GitLab and Bitbucket send and serve their registered /api/auth/oauth2/callback/&lt;id&gt; ([#10022](https://github.com/alethialabs-io/alethialabs/issues/10022)) ([143b433](https://github.com/alethialabs-io/alethialabs/commit/143b4339527c26f4b0d03c05f148b2aedc968ce9))

## [1.0.0-alpha.12](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.11...v1.0.0-alpha.12) (2026-12-23)


### Features

* **connectors:** auto-pairing — the setup script hands its ids back to the open connect sheet ([#9876](https://github.com/alethialabs-io/alethialabs/issues/9876)) ([59f8dcc](https://github.com/alethialabs-io/alethialabs/commit/59f8dcc4eb5560a6cb7c7429f5901dc8e91eaa10))

## [1.0.0-alpha.11](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.10...v1.0.0-alpha.11) (2026-12-22)


### Features

* **connectors:** connector identity: per-organization workload subject (tenant-scoped federation) ([#9659](https://github.com/alethialabs-io/alethialabs/issues/9659)) ([9998b5c](https://github.com/alethialabs-io/alethialabs/commit/9998b5c221c1c17b61bc2d437193274a30d78c3c))
* **db:** operator read role — alethia_readonly over reviewed ops_readonly views ([#9675](https://github.com/alethialabs-io/alethialabs/issues/9675)) ([2998882](https://github.com/alethialabs-io/alethialabs/commit/2998882f8611db4ee456b472804c0ad09b0b2a02))


### Bug Fixes

* **cost:** price every plan or say why not — INFRACOST_API_KEY to the prod runner + cost_estimate ([#9657](https://github.com/alethialabs-io/alethialabs/issues/9657)) ([ffaa7ca](https://github.com/alethialabs-io/alethialabs/commit/ffaa7ca4080c760e7e7a50f95fe168ec9ef32fd4))
* **deploy:** publish no internal service port on the production host ([#9699](https://github.com/alethialabs-io/alethialabs/issues/9699)) ([0ca9611](https://github.com/alethialabs-io/alethialabs/commit/0ca96111b6913f0b7068c53eb7deb5d864f3c034))
* **deploy:** the hosted runner gets an allowlisted environment, not the box .env ([#9676](https://github.com/alethialabs-io/alethialabs/issues/9676)) ([8a3849a](https://github.com/alethialabs-io/alethialabs/commit/8a3849a981b9f6fdf2e27947146a98055726037d))
* **deploy:** the hosted runner's job network carries no internal service ([#9677](https://github.com/alethialabs-io/alethialabs/issues/9677)) ([6e8fca2](https://github.com/alethialabs-io/alethialabs/commit/6e8fca2f4b158cf21b49776640585c67c42d9c81))
* **runner:** delegate a cgroup v2 subtree so hosted job containers get their limits ([#9754](https://github.com/alethialabs-io/alethialabs/issues/9754)) ([7eb796c](https://github.com/alethialabs-io/alethialabs/commit/7eb796c6b26a3df9e222da51a10343d6d743cd9f))
* **runner:** hosted runner isolates every job (defense in depth) ([#9658](https://github.com/alethialabs-io/alethialabs/issues/9658)) ([026a287](https://github.com/alethialabs-io/alethialabs/commit/026a287255ee06349a6fa38fa11d3a7e2ad37e0d))

## [1.0.0-alpha.10](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.9...v1.0.0-alpha.10) (2026-12-20)


### Bug Fixes

* **oneclick:** with no domain, serve HTTPS on the public IP so MCP discovery works from outside ([#9584](https://github.com/alethialabs-io/alethialabs/issues/9584)) ([c605b2c](https://github.com/alethialabs-io/alethialabs/commit/c605b2c5f7915889de450ec6def3df5d82f8e4d3)), refs [#9289](https://github.com/alethialabs-io/alethialabs/issues/9289)

## [1.0.0-alpha.9](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.8...v1.0.0-alpha.9) (2026-12-18)


### Bug Fixes

* **deploy:** a prod deploy can no longer cut its own tunnel ([#9546](https://github.com/alethialabs-io/alethialabs/issues/9546)) ([#9547](https://github.com/alethialabs-io/alethialabs/issues/9547)) ([409a20d](https://github.com/alethialabs-io/alethialabs/commit/409a20dfc623ea3d437d9b9674ece0effd439b17))

## [1.0.0-alpha.8](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.7...v1.0.0-alpha.8) (2026-12-15)


### Bug Fixes

* **release:** cut platform 1.0.0-alpha.8 and correct how a refused chart is recovered ([#9399](https://github.com/alethialabs-io/alethialabs/issues/9399)) ([8ef5679](https://github.com/alethialabs-io/alethialabs/commit/8ef567992adab2f42913aa828f138e4c94db184e))

## [1.0.0-alpha.7](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.6...v1.0.0-alpha.7) (2026-12-15)


### Features

* **programme:** publish the beta B1–B9 evaluation as live JSON, hourly, without a commit ([#9251](https://github.com/alethialabs-io/alethialabs/issues/9251)) ([908352c](https://github.com/alethialabs-io/alethialabs/commit/908352c8045eaa7723a3445ccaf6b45b702ca838))
* **selfhost:** L3 on Hetzner gets a public IP-address origin and runs the cluster round trip ([#9374](https://github.com/alethialabs-io/alethialabs/issues/9374)) ([a6208ca](https://github.com/alethialabs-io/alethialabs/commit/a6208ca2085013c800da91a4cdd01886fc82ad93))


### Bug Fixes

* **install:** an upgrade checks out the ref it just fetched, so re-running the installer at a new tag works ([#9328](https://github.com/alethialabs-io/alethialabs/issues/9328)) ([cfb85c0](https://github.com/alethialabs-io/alethialabs/commit/cfb85c0266c727b3876571598204913d736e14e0)), refs [#9126](https://github.com/alethialabs-io/alethialabs/issues/9126)

## [1.0.0-alpha.6](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.5...v1.0.0-alpha.6) (2026-12-09)


### Features

* **billing:** paid go-live switch — lands now, opens on the first sale day (2027-01-02, Sofia) via a date gate ([#8552](https://github.com/alethialabs-io/alethialabs/issues/8552)) ([2fe8418](https://github.com/alethialabs-io/alethialabs/commit/2fe84186b3ee21e3e7bab7518e6248ed5e0ce290))


### Bug Fixes

* **release:** clear the chart vulnerability gate — docs drops npm, kubectl to v1.36.8, reviewed upstream-binary entries ([#9140](https://github.com/alethialabs-io/alethialabs/issues/9140)) ([694239e](https://github.com/alethialabs-io/alethialabs/commit/694239e3033ab10838c7e8d4ac500151f56a54b9))

## [1.0.0-alpha.5](https://github.com/alethialabs-io/alethialabs/compare/v1.0.0-alpha.4...v1.0.0-alpha.5) (2026-12-09)


### Features

* **billing:** remove the legacy plan id team; rename *_TEAM price env vars to *_PRO ([#8323](https://github.com/alethialabs-io/alethialabs/issues/8323)) ([#8880](https://github.com/alethialabs-io/alethialabs/issues/8880)) ([604e4ab](https://github.com/alethialabs-io/alethialabs/commit/604e4abfc079fb6e5d8995d742ec0c74fd1f4268))
* **helm:** backup and restore in the compose archive format (EDN-H9b) ([#9021](https://github.com/alethialabs-io/alethialabs/issues/9021)) ([ba4436b](https://github.com/alethialabs-io/alethialabs/commit/ba4436b894d96ac882a21c0acb88e4b76ba93528)), closes [#8981](https://github.com/alethialabs-io/alethialabs/issues/8981)
* **helm:** EDN-H9a chart seams — in-cluster secrets Job, image map, restricted pods, podLabels ([#9003](https://github.com/alethialabs-io/alethialabs/issues/9003)) ([b35722f](https://github.com/alethialabs-io/alethialabs/commit/b35722f8927eec7b58d4e512dcfc08c9b794ddeb))
* **helm:** optional OpenFGA in the chart, pinned through images.openfga (EDN-H9-F1) ([#9084](https://github.com/alethialabs-io/alethialabs/issues/9084)) ([2b40bfd](https://github.com/alethialabs-io/alethialabs/commit/2b40bfd266dd648af9914dd74391ca2a30fe6c62))
* **oneclick:** pin the one-click templates to a release, harden them, fail on an unhealthy install (EDN-H10a) ([#9019](https://github.com/alethialabs-io/alethialabs/issues/9019)) ([9f4bc41](https://github.com/alethialabs-io/alethialabs/commit/9f4bc41f89104fe752d4c897bbf64a5e162a972e)), closes [#8989](https://github.com/alethialabs-io/alethialabs/issues/8989)
* **selfhost:** install CI legs L1–L4, backup and restore scripts (EDN-H4) ([#8879](https://github.com/alethialabs-io/alethialabs/issues/8879)) ([716f99c](https://github.com/alethialabs-io/alethialabs/commit/716f99c6bac9e8bb64b46eb0e5b632f21bc8209c))
* **selfhost:** the Helm chart minimum — manifest secrets by reference, a registering runner, a pinned release (EDN-H8) ([#8862](https://github.com/alethialabs-io/alethialabs/issues/8862)) ([b0c5858](https://github.com/alethialabs-io/alethialabs/commit/b0c5858e064842c0a00fea968bb664605a084e22))
* **selfhost:** tunnel mode preserves the real client IP behind the local cloudflared ([#9014](https://github.com/alethialabs-io/alethialabs/issues/9014)) ([0dd4a8c](https://github.com/alethialabs-io/alethialabs/commit/0dd4a8c6e40be0bcb7ca6b99b0356ec3f0cc8c1c))


### Bug Fixes

* **brand:** drop the Services link from the site header and footer ([#8727](https://github.com/alethialabs-io/alethialabs/issues/8727)) ([b0cbb67](https://github.com/alethialabs-io/alethialabs/commit/b0cbb67ceb5294aaf2b0a6427968fda45e746685))
* **selfhost:** Caddy boots without an ACME email; L4 shows why a pod died ([#6941](https://github.com/alethialabs-io/alethialabs/issues/6941)) ([#8890](https://github.com/alethialabs-io/alethialabs/issues/8890)) ([8799148](https://github.com/alethialabs-io/alethialabs/commit/8799148e7759937b4a3b70c3a0607da44e3c6885))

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
