# Changelog

## [0.26.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.25.0...runner-v0.26.0) (2027-01-01)


### Features

* **clusters:** the version shown is the version running ([#10792](https://github.com/alethialabs-io/alethialabs/issues/10792)) ([4686955](https://github.com/alethialabs-io/alethialabs/commit/46869556128d6c6ab11d8641fd2a090ef6b25b46))
* **hetzner:** production gets three control-plane nodes behind an API load balancer ([#10851](https://github.com/alethialabs-io/alethialabs/issues/10851)) ([3eccf65](https://github.com/alethialabs-io/alethialabs/commit/3eccf6531acb8d77acfe31e82d2257e76a01e0c9))

## [0.25.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.24.0...runner-v0.25.0) (2026-12-30)


### Features

* **cloud:** civo provisioning template + provider — managed Kubernetes, hidden until a floor proof ([#10058](https://github.com/alethialabs-io/alethialabs/issues/10058)) ([0a3b1ff](https://github.com/alethialabs-io/alethialabs/commit/0a3b1ffd216d86376b5db3ddaa7fc9438e33afaf))
* **cloud:** ovh foundation — enum + migration, hidden catalog entry, runner service-account export ([#10063](https://github.com/alethialabs-io/alethialabs/issues/10063)) ([854a223](https://github.com/alethialabs-io/alethialabs/commit/854a223365dbfc223b04cf294fa1cee4a11f5239))
* **e2e:** an unarmed, dispatch-only civo leg in the T2 nightly (floor only) ([#10264](https://github.com/alethialabs-io/alethialabs/issues/10264)) ([6e830c3](https://github.com/alethialabs-io/alethialabs/commit/6e830c32c64cf9e7dccaaeac9c08f1fec193ad67))
* **runner:** job phases, a per-resource apply record, and the plan's before-values and paths ([#10129](https://github.com/alethialabs-io/alethialabs/issues/10129)) ([4597a26](https://github.com/alethialabs-io/alethialabs/commit/4597a26c16adb00eca5480cd3f86ffed9b578c9b))
* **runner:** name a project's objects from an optional resource_name ([#10492](https://github.com/alethialabs-io/alethialabs/issues/10492)) ([d45b1d2](https://github.com/alethialabs-io/alethialabs/commit/d45b1d290dbc21bf6fbbd374ad9aabab746a8992))


### Bug Fixes

* **runner:** mint a read-only kubeconfig on civo; refuse its year-long admin certificate by the 8h cap ([#10287](https://github.com/alethialabs-io/alethialabs/issues/10287)) ([02d42db](https://github.com/alethialabs-io/alethialabs/commit/02d42db70f107d44dd881f657409ad5e11b1322d))

## [0.24.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.23.2...runner-v0.24.0) (2026-12-24)


### Features

* **gitops:** renew ArgoCD's GitLab and Bitbucket repo credentials from scoped bot credentials ([#9934](https://github.com/alethialabs-io/alethialabs/issues/9934)) ([d1359cd](https://github.com/alethialabs-io/alethialabs/commit/d1359cd47d2879c5a6da4d40e73ace4235c0716f))
* **runner:** classify account-level cloud blocks (quota, region access, risk control, disabled APIs) with a hint naming the fix ([#9927](https://github.com/alethialabs-io/alethialabs/issues/9927)) ([a0c8cea](https://github.com/alethialabs-io/alethialabs/commit/a0c8cead4b2e93eff3a99c89b7c25c96ec539bf7))

## [0.23.2](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.23.1...runner-v0.23.2) (2026-12-24)


### Bug Fixes

* **e2e:** Alibaba keyless CLI session name comes from a profile, not the env ([#9891](https://github.com/alethialabs-io/alethialabs/issues/9891)) ([9003e1e](https://github.com/alethialabs-io/alethialabs/commit/9003e1e884741f66e9d0b7da75f0f04b1577770e))

## [0.23.1](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.23.0...runner-v0.23.1) (2026-12-22)


### Bug Fixes

* **azure:** resource-group-scoped deploys run in their group; setup confines a re-used identity; preflight refuses an unconfined one ([#9824](https://github.com/alethialabs-io/alethialabs/issues/9824)) ([23fbfb0](https://github.com/alethialabs-io/alethialabs/commit/23fbfb0e814e4f47137251d472aeb1032b871f0b))
* **runner:** an Azure job's egress admits Key Vault's data plane, Graph and the Microsoft Container Registry ([#9861](https://github.com/alethialabs-io/alethialabs/issues/9861)) ([48842f8](https://github.com/alethialabs-io/alethialabs/commit/48842f86ad9de094da2af18fd94ee25e486e8178))

## [0.23.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.22.0...runner-v0.23.0) (2026-12-22)


### Features

* **azure:** resource-group-scoped connector mode — role on one group, nothing subscription-wide but a read-only catalog role ([#9802](https://github.com/alethialabs-io/alethialabs/issues/9802)) ([4033559](https://github.com/alethialabs-io/alethialabs/commit/403355908f116ac22286891b1b8860ac6c2d9ac6))
* **runner:** sign a bring-your-own module's apply only after the reviewed plan's signed receipt verifies ([#9808](https://github.com/alethialabs-io/alethialabs/issues/9808)) ([1f272fa](https://github.com/alethialabs-io/alethialabs/commit/1f272faa033d75276493d35cecb1e59e36470cfe))
* **sandbox:** per-job egress proxy for job containers, behind a setting ([#9702](https://github.com/alethialabs-io/alethialabs/issues/9702)) ([391f8ec](https://github.com/alethialabs-io/alethialabs/commit/391f8ec4982456dbdbdbcf214599cc0e9c27f7b6))


### Bug Fixes

* **alibaba:** authenticate tofu keylessly through an assume_role_with_oidc block ([#9792](https://github.com/alethialabs-io/alethialabs/issues/9792)) ([668ff00](https://github.com/alethialabs-io/alethialabs/commit/668ff00d40fc25f5e7f8aa73a1c3a2d83acd48ba))
* aws full bar argocd-ready — git credential renewal in T2, durable Vault bootstrap, external-dns zone pin ([#9635](https://github.com/alethialabs-io/alethialabs/issues/9635)) ([67e3b1c](https://github.com/alethialabs-io/alethialabs/commit/67e3b1c690c45f3313c4c905ded57f64135eb8e0))
* **console:** beta-run UX — address wrapping, failure summary, partial-deploy status, Destroy from the list, Security reason ([#9668](https://github.com/alethialabs-io/alethialabs/issues/9668)) ([ff49323](https://github.com/alethialabs-io/alethialabs/commit/ff49323cacb301baf3af7cb012da6e670f77afbb))
* **cost:** price every plan or say why not — INFRACOST_API_KEY to the prod runner + cost_estimate ([#9657](https://github.com/alethialabs-io/alethialabs/issues/9657)) ([ffaa7ca](https://github.com/alethialabs-io/alethialabs/commit/ffaa7ca4080c760e7e7a50f95fe168ec9ef32fd4))
* **deploy:** the hosted runner gets an allowlisted environment, not the box .env ([#9676](https://github.com/alethialabs-io/alethialabs/issues/9676)) ([8a3849a](https://github.com/alethialabs-io/alethialabs/commit/8a3849a981b9f6fdf2e27947146a98055726037d))
* **deploy:** the hosted runner's job network carries no internal service ([#9677](https://github.com/alethialabs-io/alethialabs/issues/9677)) ([6e8fca2](https://github.com/alethialabs-io/alethialabs/commit/6e8fca2f4b158cf21b49776640585c67c42d9c81))
* **infracost:** run the baked binary, never download in the runner image ([#9667](https://github.com/alethialabs-io/alethialabs/issues/9667)) ([02bd898](https://github.com/alethialabs-io/alethialabs/commit/02bd898135ad31df9270885c4b085bdd556060a6))
* **runner:** delegate a cgroup v2 subtree so hosted job containers get their limits ([#9754](https://github.com/alethialabs-io/alethialabs/issues/9754)) ([7eb796c](https://github.com/alethialabs-io/alethialabs/commit/7eb796c6b26a3df9e222da51a10343d6d743cd9f))
* **runner:** hosted runner isolates every job (defense in depth) ([#9658](https://github.com/alethialabs-io/alethialabs/issues/9658)) ([026a287](https://github.com/alethialabs-io/alethialabs/commit/026a287255ee06349a6fa38fa11d3a7e2ad37e0d))
* **runner:** read environment outputs from the state document, not with tofu output ([#9701](https://github.com/alethialabs-io/alethialabs/issues/9701)) ([71dccb4](https://github.com/alethialabs-io/alethialabs/commit/71dccb4a4287a76136b36cddab70c2ef17e9f2ea))
* **runner:** run every job type that reads tenant input through the sandbox ([#9674](https://github.com/alethialabs-io/alethialabs/issues/9674)) ([2c8eb10](https://github.com/alethialabs-io/alethialabs/commit/2c8eb109f5df5e6f92860c3ca41f81cb1d93db9d))
* **runner:** sign a bring-your-own module's receipt only against a plan hash the runner computed ([#9789](https://github.com/alethialabs-io/alethialabs/issues/9789)) ([1862884](https://github.com/alethialabs-io/alethialabs/commit/18628848ff8800ea9ef80a4b2b0794c553c558ec))
* **runner:** sign a trusted stage's receipt in the runner; carry the stage's AWS settings to every tool ([#9759](https://github.com/alethialabs-io/alethialabs/issues/9759)) ([8bc6120](https://github.com/alethialabs-io/alethialabs/commit/8bc612061c28d1b5cb676ffaac8a9b661f285582))
* **sandbox:** a self-operated runner's AWS credentials reach its job containers ([#9733](https://github.com/alethialabs-io/alethialabs/issues/9733)) ([9dce6ae](https://github.com/alethialabs-io/alethialabs/commit/9dce6aed6dbee12d0178b160b7d6bd3280f70b50))

## [0.22.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.21.1...runner-v0.22.0) (2026-12-18)


### Features

* **gitops:** take the GitOps binding's cluster issuer and keys from a trusted source ([#9522](https://github.com/alethialabs-io/alethialabs/issues/9522)) ([#9523](https://github.com/alethialabs-io/alethialabs/issues/9523)) ([29af228](https://github.com/alethialabs-io/alethialabs/commit/29af228b4053d98e5f571c065c74a016b4d51b69))
* **runner:** keep ArgoCD's GitHub repository credentials fresh past the one-hour token ([#9439](https://github.com/alethialabs-io/alethialabs/issues/9439)) ([8852920](https://github.com/alethialabs-io/alethialabs/commit/88529208ac852a3d7fab3c264238b3c2bb59f537))


### Bug Fixes

* **gitops:** refresher names exactly the Secrets written, and is removed when none are ([#9446](https://github.com/alethialabs-io/alethialabs/issues/9446)) ([#9514](https://github.com/alethialabs-io/alethialabs/issues/9514)) ([8474d31](https://github.com/alethialabs-io/alethialabs/commit/8474d31813a40f54ecbfc08a15bb046adac75e44))
* **jobs:** stop a live runner's job that recovery failed, and flag its late report as orphan risk ([#9484](https://github.com/alethialabs-io/alethialabs/issues/9484)) ([0eaa86f](https://github.com/alethialabs-io/alethialabs/commit/0eaa86fb4ee35d06146a4cf026a73d9c603135c6))
* **runner:** classify and retry a cloud-capacity apply failure ([#9543](https://github.com/alethialabs-io/alethialabs/issues/9543)) ([#9552](https://github.com/alethialabs-io/alethialabs/issues/9552)) ([f5e52f4](https://github.com/alethialabs-io/alethialabs/commit/f5e52f41d04695c3e20ac80f5bbd095f5e6a8855))

## [0.21.1](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.21.0...runner-v0.21.1) (2026-12-15)


### Bug Fixes

* **runner:** retry a transient Google 5xx when minting a GCP token ([#9331](https://github.com/alethialabs-io/alethialabs/issues/9331)) ([5afd1dc](https://github.com/alethialabs-io/alethialabs/commit/5afd1dcdffe102fe3a157f1a627e359790896036)), refs [#9305](https://github.com/alethialabs-io/alethialabs/issues/9305)

## [0.21.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.20.0...runner-v0.21.0) (2026-12-10)


### Features

* **sandbox:** run the per-job stage with a read-only root filesystem; every write goes to the workdir ([#9232](https://github.com/alethialabs-io/alethialabs/issues/9232)) ([#9234](https://github.com/alethialabs-io/alethialabs/issues/9234)) ([0c1577f](https://github.com/alethialabs-io/alethialabs/commit/0c1577ffd58d555d0080b99f4f525dcc9a179d58))


### Bug Fixes

* **sandbox:** run the stage as the runner's uid:gid on a rootful engine; prove it under rootful docker in CI ([#9225](https://github.com/alethialabs-io/alethialabs/issues/9225)) ([4c063b6](https://github.com/alethialabs-io/alethialabs/commit/4c063b6a0c86c20cad5951dd3558fef638e2b347))
* **sandbox:** the stage runs as the runner's uid under rootless podman, whatever the image's default user ([#9230](https://github.com/alethialabs-io/alethialabs/issues/9230)) ([#9231](https://github.com/alethialabs-io/alethialabs/issues/9231)) ([003b86d](https://github.com/alethialabs-io/alethialabs/commit/003b86daed0f433d9f50da2ff8e9e5d910f591ac))

## [0.20.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.19.0...runner-v0.20.0) (2026-12-10)


### Features

* **sandbox:** mount one verified OpenTofu engine read-only into the per-job sandbox (IAC-P2 follow-up) ([#9208](https://github.com/alethialabs-io/alethialabs/issues/9208)) ([afd8cc1](https://github.com/alethialabs-io/alethialabs/commit/afd8cc198dc88ff5237b8e8becf98d8a674a9110))
* **tofu:** bake the supported minors and download any other engine, cosign-verified (IAC-P2e) ([#9196](https://github.com/alethialabs-io/alethialabs/issues/9196)) ([27641ad](https://github.com/alethialabs-io/alethialabs/commit/27641ad9859f6ec6c6157aac556da6747c90482f))
* **tofu:** engine and provider mirrors — ALETHIA_ENGINE_SOURCE and TF_CLI_CONFIG_FILE (IAC-P2g) ([#9205](https://github.com/alethialabs-io/alethialabs/issues/9205)) ([67843a6](https://github.com/alethialabs-io/alethialabs/commit/67843a658828836531e943eaea5156f87ed15495))
* **tofu:** engine resolver — pin, .opentofu-version, required_version, default, then the ratchet (IAC-P2d) ([#9174](https://github.com/alethialabs-io/alethialabs/issues/9174)) ([38c20bb](https://github.com/alethialabs-io/alethialabs/commit/38c20bbbabca5dec8a6051d09affd50d586bb7b9))

## [0.19.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.18.0...runner-v0.19.0) (2026-12-09)


### Features

* **runner:** verify the OpenTofu release signature with cosign at image build (IAC-P1b) ([#9092](https://github.com/alethialabs-io/alethialabs/issues/9092)) ([e82b691](https://github.com/alethialabs-io/alethialabs/commit/e82b6917f6d70e455a7bd5ac49c569482d478edf))

## [0.18.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.17.0...runner-v0.18.0) (2026-12-09)


### Features

* **runner:** move the baked OpenTofu engine to 1.13.11 and retire the hetzner 1.9.4 exclusion (IAC-P1a) ([#9080](https://github.com/alethialabs-io/alethialabs/issues/9080)) ([28b8b2e](https://github.com/alethialabs-io/alethialabs/commit/28b8b2e81ad5ec7da8844101242f031a30b5c0f8))

## [0.17.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.16.0...runner-v0.17.0) (2026-12-08)


### Features

* **runner:** check the OpenTofu engine version and record requested vs running in the job log and metadata (IAC-P0a) ([#9068](https://github.com/alethialabs-io/alethialabs/issues/9068)) ([55718c4](https://github.com/alethialabs-io/alethialabs/commit/55718c4b252a68ebe19dcd2623609412daf10af3))

## [0.16.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.15.0...runner-v0.16.0) (2026-12-08)


### Features

* **runner:** the DESIGN_FILE job renders and plans alethia.yaml from reads frozen at enqueue ([#8229](https://github.com/alethialabs-io/alethialabs/issues/8229)) ([e3804cd](https://github.com/alethialabs-io/alethialabs/commit/e3804cd406e7dad74ebc0903b553bb5bdf59202a)), closes [#6877](https://github.com/alethialabs-io/alethialabs/issues/6877)


### Bug Fixes

* **runner:** db-authproxy names the server's default plugin upstream, so MySQL asks for the token ([#8799](https://github.com/alethialabs-io/alethialabs/issues/8799)) ([#8907](https://github.com/alethialabs-io/alethialabs/issues/8907)) ([9e3d73e](https://github.com/alethialabs-io/alethialabs/commit/9e3d73e17bb174d86e43fc5b572e4e1aca8db960))
* **runner:** retry release-asset downloads in the runner-base image build ([#8394](https://github.com/alethialabs-io/alethialabs/issues/8394)) ([e406a6c](https://github.com/alethialabs-io/alethialabs/commit/e406a6c3efa639caa564f0e78ed0f5b9dd1ea44a))

## [0.15.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.14.0...runner-v0.15.0) (2026-11-29)


### Features

* **db:** git wave schema and its one migration (GIT-S1) ([#8137](https://github.com/alethialabs-io/alethialabs/issues/8137)) ([cfc74bc](https://github.com/alethialabs-io/alethialabs/commit/cfc74bc6c09395ef4177c0edaccb753148b23d3c))

## [0.14.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.13.0...runner-v0.14.0) (2026-11-28)


### Features

* **console:** backfill: bring stored plan metadata to the current shape ([#7949](https://github.com/alethialabs-io/alethialabs/issues/7949)) ([#7953](https://github.com/alethialabs-io/alethialabs/issues/7953)) ([a1b7d67](https://github.com/alethialabs-io/alethialabs/commit/a1b7d6750c8f21d4a7a1dc6c8ddd98e34f3b9bd5))

## [0.13.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.12.0...runner-v0.13.0) (2026-11-27)


### Features

* **agents:** a destroy approval binds to a destroy-mode plan ([#7764](https://github.com/alethialabs-io/alethialabs/issues/7764)) ([165cc3c](https://github.com/alethialabs-io/alethialabs/commit/165cc3cdc622f86b6134d1cc189115ddd208b6cf))
* **runner:** apply plan metadata keeps only each resource's identity, actions and planned values ([#7800](https://github.com/alethialabs-io/alethialabs/issues/7800)) ([7252786](https://github.com/alethialabs-io/alethialabs/commit/7252786f79b793245def2e8b8eec2513d5427bd7)), closes [#7798](https://github.com/alethialabs-io/alethialabs/issues/7798)

## [0.12.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.11.0...runner-v0.12.0) (2026-11-25)


### Features

* **agents:** deploys apply the reviewed plan (AGT-S0b) ([#7410](https://github.com/alethialabs-io/alethialabs/issues/7410)) ([908cbcc](https://github.com/alethialabs-io/alethialabs/commit/908cbcc9279b59ab532ce9db105f945960294151))
* **runner:** validate repository URLs before cloning ([#7534](https://github.com/alethialabs-io/alethialabs/issues/7534)) ([d3c5733](https://github.com/alethialabs-io/alethialabs/commit/d3c573381eec63cc8b7964c4162600adc3e9c488)), closes [#7526](https://github.com/alethialabs-io/alethialabs/issues/7526)
* **selfhost:** start-up configuration check in the console and the runner (EDN-H2) ([#7472](https://github.com/alethialabs-io/alethialabs/issues/7472)) ([cf8544f](https://github.com/alethialabs-io/alethialabs/commit/cf8544ff29cd1e74c25cafae0f06da44ee19efb5))

## [0.11.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.10.1...runner-v0.11.0) (2026-11-22)


### Features

* **runner:** verify an apply against the reviewed plan's digest when the job carries one ([#6786](https://github.com/alethialabs-io/alethialabs/issues/6786)) ([2b155cc](https://github.com/alethialabs-io/alethialabs/commit/2b155ccc89b3edb1705458ff6c38bf87c8724eca))


### Bug Fixes

* **runner:** db-authproxy verifies the upstream against the pinned database CA bundle ([#7238](https://github.com/alethialabs-io/alethialabs/issues/7238)) ([12ebe43](https://github.com/alethialabs-io/alethialabs/commit/12ebe43645c13343da269f283be5eaa054c9f806))

## [0.10.1](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.10.0...runner-v0.10.1) (2026-11-14)


### Bug Fixes

* **gitops:** refuse GitOps add-on delivery off GitHub, and send each provider its git username ([#6599](https://github.com/alethialabs-io/alethialabs/issues/6599)) ([#6640](https://github.com/alethialabs-io/alethialabs/issues/6640)) ([170e629](https://github.com/alethialabs-io/alethialabs/commit/170e629ccf74dd0a8ac4f32ae0f463bce6d022d2))
* **git:** request a git token for each repo a job clones, not one for the whole job ([#6611](https://github.com/alethialabs-io/alethialabs/issues/6611)) ([#6624](https://github.com/alethialabs-io/alethialabs/issues/6624)) ([ad6f845](https://github.com/alethialabs-io/alethialabs/commit/ad6f845603efeb1e744ff548081064c70d69b45b))

## [0.10.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.9.0...runner-v0.10.0) (2026-11-12)


### Features

* **byo-charts:** decide a namespace's admission mode from the chart's history, and give warn → enforce a product path ([#6541](https://github.com/alethialabs-io/alethialabs/issues/6541)) ([#6571](https://github.com/alethialabs-io/alethialabs/issues/6571)) ([232c29d](https://github.com/alethialabs-io/alethialabs/commit/232c29d53bad8f51234167a51756f2c10524a5ad))


### Bug Fixes

* **git:** resolve the git provider from the repo's exact host, and refuse an unknown one ([#6600](https://github.com/alethialabs-io/alethialabs/issues/6600)) ([#6606](https://github.com/alethialabs-io/alethialabs/issues/6606)) ([7e59c7b](https://github.com/alethialabs-io/alethialabs/commit/7e59c7b6df07df2a93257881c78337bf0f7233de))

## [0.9.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.8.0...runner-v0.9.0) (2026-11-11)


### Features

* **byo-charts:** a BYO chart may not target the project's preview namespaces ([#6494](https://github.com/alethialabs-io/alethialabs/issues/6494)) ([#6517](https://github.com/alethialabs-io/alethialabs/issues/6517)) ([473e4b8](https://github.com/alethialabs-io/alethialabs/commit/473e4b8998b182848105c199b161f8b17f23d85f))
* **byo-charts:** every BYO chart, git or OCI, deploys under its hardened project into a namespace of its own ([#6454](https://github.com/alethialabs-io/alethialabs/issues/6454)) ([b4aca3e](https://github.com/alethialabs-io/alethialabs/commit/b4aca3e6e16f43f968cfdf7f8505111ee81f43e2))
* **byo-charts:** per-binding MySQL users and a database facet ([#6467](https://github.com/alethialabs-io/alethialabs/issues/6467)) ([#6520](https://github.com/alethialabs-io/alethialabs/issues/6520)) ([3cdcce6](https://github.com/alethialabs-io/alethialabs/commit/3cdcce6d63e242245e3c1265cc75d0bf2047d2aa))
* **byo-charts:** run the BYO users Job and bind charts only to provisioned users ([#6466](https://github.com/alethialabs-io/alethialabs/issues/6466)) ([#6503](https://github.com/alethialabs-io/alethialabs/issues/6503)) ([6f14f0c](https://github.com/alethialabs-io/alethialabs/commit/6f14f0c0a7346b9376fe1c0b7bb3b10ee417a163))
* **db-bootstrap:** verify the managed database server's certificate (MySQL and Postgres) ([#6553](https://github.com/alethialabs-io/alethialabs/issues/6553)) ([c31af38](https://github.com/alethialabs-io/alethialabs/commit/c31af3875e02a1a8c3d107de91d06495dcd26ba7))
* **runner:** db-bootstrap --byo-users renders per-binding Postgres users ([#6465](https://github.com/alethialabs-io/alethialabs/issues/6465)) ([#6475](https://github.com/alethialabs-io/alethialabs/issues/6475)) ([f24b1a0](https://github.com/alethialabs-io/alethialabs/commit/f24b1a088c4337ec24944df58a5c8c9a2d4fa164))


### Bug Fixes

* **azure:** call the real ARM action listClusterUserCredential (singular) ([#5407](https://github.com/alethialabs-io/alethialabs/issues/5407)) ([95a82e6](https://github.com/alethialabs-io/alethialabs/commit/95a82e64b40760e9e49b972c5105046067ee80db)), closes [#5287](https://github.com/alethialabs-io/alethialabs/issues/5287)
* **placements:** refuse platform and host namespaces for a namespace placement ([#6551](https://github.com/alethialabs-io/alethialabs/issues/6551)) ([#6555](https://github.com/alethialabs-io/alethialabs/issues/6555)) ([75b8cd7](https://github.com/alethialabs-io/alethialabs/commit/75b8cd7120cef1451cf764dd24e0e1f0e55f7393))
* **provisioner:** remove bootstrap-only hooks whose operation ended without a delete policy ([#6418](https://github.com/alethialabs-io/alethialabs/issues/6418)) ([8dd0d4c](https://github.com/alethialabs-io/alethialabs/commit/8dd0d4cc6a4eea017d0bc2af43b759e2252b6be1)), closes [#6413](https://github.com/alethialabs-io/alethialabs/issues/6413)
* **runner,console:** a mint result refused for lost ownership answers 403, not 409 ([#5945](https://github.com/alethialabs-io/alethialabs/issues/5945)) ([#5955](https://github.com/alethialabs-io/alethialabs/issues/5955)) ([7a5e0d5](https://github.com/alethialabs-io/alethialabs/commit/7a5e0d59b30f8417a8cbad6684bd5346c6794ad9))

## [0.8.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.7.0...runner-v0.8.0) (2026-10-02)


### Features

* **kubeaccess:** seams contract for short-lived kubeconfig mints ([#5292](https://github.com/alethialabs-io/alethialabs/issues/5292)) ([30b07f5](https://github.com/alethialabs-io/alethialabs/commit/30b07f524567e7626fd38837f12a97e572e0d3ed))
* **runner:** MINT_KUBECONFIG executor for all five clouds, sealed to the client key ([#5321](https://github.com/alethialabs-io/alethialabs/issues/5321)) ([efa0797](https://github.com/alethialabs-io/alethialabs/commit/efa079740c77150b60ca834aba114336f04cd14b)), closes [#5283](https://github.com/alethialabs-io/alethialabs/issues/5283)


### Bug Fixes

* **drift:** dismiss a GKE cluster's node_pool/node_config back-reference to its managed node pools ([#5231](https://github.com/alethialabs-io/alethialabs/issues/5231)) ([2f1a403](https://github.com/alethialabs-io/alethialabs/commit/2f1a403d1a85decb0b411d06e6d90af47708302c))
* **e2e:** serve the talosconfig channel in the harness, and name the cause when a placement cannot reach its Fabric ([#5137](https://github.com/alethialabs-io/alethialabs/issues/5137)) ([1e261a1](https://github.com/alethialabs-io/alethialabs/commit/1e261a1d3e7f20858bfa55eb4aa88c349be9ec0e))
* **provisioner:** mint the hetzner admin kubeconfig per use; lower its lifetime to 1h ([#5340](https://github.com/alethialabs-io/alethialabs/issues/5340)) ([9547da3](https://github.com/alethialabs-io/alethialabs/commit/9547da303377bc50fb4f1eeeb7399c92b7f36949))
* **runner,console:** a hetzner placement DESTROY gets the Fabric talosconfig ([#5150](https://github.com/alethialabs-io/alethialabs/issues/5150)) ([d763182](https://github.com/alethialabs-io/alethialabs/commit/d7631829799ef6b221d94511ccf9457c51cbd6fc))
* **runner,sandbox:** carry per-job stage secrets to the container child on sandbox.Spec ([#5155](https://github.com/alethialabs-io/alethialabs/issues/5155)) ([6446c3a](https://github.com/alethialabs-io/alethialabs/commit/6446c3aa0427850ac046505d185bcddf55396b8e)), closes [#5151](https://github.com/alethialabs-io/alethialabs/issues/5151)
* **runner:** never discard a refused status post, never requeue a DEPLOY whose apply started ([#5177](https://github.com/alethialabs-io/alethialabs/issues/5177)) ([1ebc975](https://github.com/alethialabs-io/alethialabs/commit/1ebc975b9cb28ad891576d34a5c1f77f902e3511))
* **runner:** refuse an admin kubeconfig mint whose real lifetime exceeds the 8h TTL ceiling ([#5331](https://github.com/alethialabs-io/alethialabs/issues/5331)) ([a22f494](https://github.com/alethialabs-io/alethialabs/commit/a22f494459bcf391f78d24ad52f45738057aba6d))

## [0.7.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.6.0...runner-v0.7.0) (2026-09-23)


### Features

* **e2e:** a pre-apply spend control on every matrix cloud — gcp/azure ceilings, a hetzner type cap, an alibaba prepaid refusal ([#2385](https://github.com/alethialabs-io/alethialabs/issues/2385)) ([#4977](https://github.com/alethialabs-io/alethialabs/issues/4977)) ([824f5c9](https://github.com/alethialabs-io/alethialabs/commit/824f5c9261b1f1c8a7dcf02c38f006b2465cd898))


### Bug Fixes

* **compat:** the console judged what the apply gate refused to decide ([#3584](https://github.com/alethialabs-io/alethialabs/issues/3584)) ([8dedd28](https://github.com/alethialabs-io/alethialabs/commit/8dedd281cc9435d7259ed2faa008d26c4f669a9f))
* **runner:** a `self` runner with no ambient credentials says so, instead of naming EC2 IMDS ([#4419](https://github.com/alethialabs-io/alethialabs/issues/4419)) ([1da1afa](https://github.com/alethialabs-io/alethialabs/commit/1da1afa711834578a3f7ed3564a06e6e40e681c6))
* **runner:** report the operator/record mismatch at CLAIM time, not after a doomed credential refresh ([#4916](https://github.com/alethialabs-io/alethialabs/issues/4916)) ([b0948ff](https://github.com/alethialabs-io/alethialabs/commit/b0948ff8d2eb2dd9212b244679f5176ff5987f89))

## [0.6.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.5.0...runner-v0.6.0) (2026-08-29)


### Features

* **addons:** vault initialises and unseals; velero installs a plugin and reaches any S3-compatible store ([#3154](https://github.com/alethialabs-io/alethialabs/issues/3154)) ([9fc2c20](https://github.com/alethialabs-io/alethialabs/commit/9fc2c2050a5411850e9b79d65eeb19214d5a3df5)), closes [#2717](https://github.com/alethialabs-io/alethialabs/issues/2717)


### Bug Fixes

* **e2e:** the ARN reached the product one level down, and the reader only ever looked at the top ([#3042](https://github.com/alethialabs-io/alethialabs/issues/3042)) ([#3132](https://github.com/alethialabs-io/alethialabs/issues/3132)) ([86f11d8](https://github.com/alethialabs-io/alethialabs/commit/86f11d8e6032b58e0fdc26792698ff4ee815f1e0))

## [0.5.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.4.0...runner-v0.5.0) (2026-08-25)


### Features

* **hetzner:** carry the secret kind as a platform-operated in-cluste… ([67ef9bf](https://github.com/alethialabs-io/alethialabs/commit/67ef9bf09c718f4fb8d1c48324c5de3fe2d1f140))
* **hetzner:** carry the secret kind as a platform-operated in-cluster Vault ([#2444](https://github.com/alethialabs-io/alethialabs/issues/2444)) ([7952b07](https://github.com/alethialabs-io/alethialabs/commit/7952b0767afe892504ae7a8b90abd800593ad3a0)), closes [#2432](https://github.com/alethialabs-io/alethialabs/issues/2432)
* **hetzner:** give the in-cluster Harbor pull credentials, and open the registry kind ([#2437](https://github.com/alethialabs-io/alethialabs/issues/2437)) ([d21679c](https://github.com/alethialabs-io/alethialabs/commit/d21679c7c3e27624001df56916bd7ee94d8fa354))

## [0.4.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.3.0...runner-v0.4.0) (2026-08-12)


### Features

* **ci:** arm the Go coverage ratchet, and revive both badges that have been dead since July ([#2001](https://github.com/alethialabs-io/alethialabs/issues/2001)) ([fa093c2](https://github.com/alethialabs-io/alethialabs/commit/fa093c2436f685b9ffa6db387130ac459de248e9))


### Bug Fixes

* **agent:** bound the ACR token exchange with its own http client ([#2203](https://github.com/alethialabs-io/alethialabs/issues/2203)) ([989e3da](https://github.com/alethialabs-io/alethialabs/commit/989e3da373c46ec60ed801cf9fadba4dd563e1c7)), closes [#2037](https://github.com/alethialabs-io/alethialabs/issues/2037)
* **agent:** derive the build Job name from the renderer instead of re-deriving it ([#2194](https://github.com/alethialabs-io/alethialabs/issues/2194)) ([f1f836a](https://github.com/alethialabs-io/alethialabs/commit/f1f836a8eadf4b09b5a767baea3d8432cb1e454d)), closes [#2032](https://github.com/alethialabs-io/alethialabs/issues/2032)
* **agent:** send the db-authproxy mysql error packet with sequence id 2 ([#2208](https://github.com/alethialabs-io/alethialabs/issues/2208)) ([fd299a8](https://github.com/alethialabs-io/alethialabs/commit/fd299a8e4125f37302af337d5021b4f5780ae63c)), closes [#2043](https://github.com/alethialabs-io/alethialabs/issues/2043)
* **agent:** write the tofu plan artifact with utils.WriteSecretFile instead of a world-readable 0644 file ([#2209](https://github.com/alethialabs-io/alethialabs/issues/2209)) ([84e5ecb](https://github.com/alethialabs-io/alethialabs/commit/84e5ecb3fc81b3b9d99c4fbb5ac4b273a9cdfe9c)), closes [#2015](https://github.com/alethialabs-io/alethialabs/issues/2015)
* **caches:** carry the allowed-CIDR list from the canvas to the deploy ([#2155](https://github.com/alethialabs-io/alethialabs/issues/2155)) ([f62cfe2](https://github.com/alethialabs-io/alethialabs/commit/f62cfe2890fd12ed91b4042c983d916dc39840f3))
* **console:** pick the component lists explicitly, and give the subtree a CI detector before enforcing ([#1980](https://github.com/alethialabs-io/alethialabs/issues/1980)) ([a8b29de](https://github.com/alethialabs-io/alethialabs/commit/a8b29de04fe025895f1b5945727c213eca984019))
* **nosql:** carry a global table's replica regions from the canvas to the deploy ([#2175](https://github.com/alethialabs-io/alethialabs/issues/2175)) ([0b548f1](https://github.com/alethialabs-io/alethialabs/commit/0b548f1c5a9f7a5ffbe3c86816e4e7a1ddc84c24)), closes [#1982](https://github.com/alethialabs-io/alethialabs/issues/1982)
* **obs:** gate each OTLP signal on its own endpoint instead of OR-ing all three ([#2226](https://github.com/alethialabs-io/alethialabs/issues/2226)) ([1338b28](https://github.com/alethialabs-io/alethialabs/commit/1338b2884aee359c47f405bbd6310c48eca9f75e))
* **provisioner:** route a namespace-placement teardown away from the full-cluster tofu destroy ([#2162](https://github.com/alethialabs-io/alethialabs/issues/2162)) ([66a556d](https://github.com/alethialabs-io/alethialabs/commit/66a556dca4e0b091e298a829d4b3a4fc26923b80))
* **runner:** AKS token minting worked only for workload identity ([#1728](https://github.com/alethialabs-io/alethialabs/issues/1728)) ([117680b](https://github.com/alethialabs-io/alethialabs/commit/117680b7ac12de2ad386935a915485b607777eb3))
* **runner:** delete two vacuous deploy-validation tests and give the safety poll a test seam ([#2227](https://github.com/alethialabs-io/alethialabs/issues/2227)) ([62c4dee](https://github.com/alethialabs-io/alethialabs/commit/62c4dee8d174c59cfccc4c690f8107df71ce8690))
* **runner:** derive the runner's own image ref instead of asking an operator for it ([#1795](https://github.com/alethialabs-io/alethialabs/issues/1795)) ([1cddd19](https://github.com/alethialabs-io/alethialabs/commit/1cddd19aa6a1edcc1b96d4fc3bee13c7308acda4)), closes [#1787](https://github.com/alethialabs-io/alethialabs/issues/1787)
* **runner:** fail closed on a config_snapshot key the contract does not model, and stop the DB-row spread that feeds it ([#1973](https://github.com/alethialabs-io/alethialabs/issues/1973)) ([44bbcf6](https://github.com/alethialabs-io/alethialabs/commit/44bbcf6452cf14e9dd7b6583b37f720116c10c2a))
* **sandbox:** make Passthrough refuse a NoEgress spec instead of silently running it ([#2163](https://github.com/alethialabs-io/alethialabs/issues/2163)) ([f11a96a](https://github.com/alethialabs-io/alethialabs/commit/f11a96a904f8ff6a5f591693ca4473c045d7ce59)), closes [#2042](https://github.com/alethialabs-io/alethialabs/issues/2042)

## [0.3.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.2.0...runner-v0.3.0) (2026-07-30)


### Features

* **compat:** apply-time COMPAT-001 fail-closed gate + compat_result metadata ([#1358](https://github.com/alethialabs-io/alethialabs/issues/1358)) ([81043d9](https://github.com/alethialabs-io/alethialabs/commit/81043d98385dbed6ac26430ce21769b23ccaee98)), closes [#1215](https://github.com/alethialabs-io/alethialabs/issues/1215)
* **compat:** formalize the 7 version couplings against matrix.json ([#1214](https://github.com/alethialabs-io/alethialabs/issues/1214)) ([#1252](https://github.com/alethialabs-io/alethialabs/issues/1252)) ([fd4b5e0](https://github.com/alethialabs-io/alethialabs/commit/fd4b5e006d6cf575d7ab029e433d5e3b8ba8e7e2))
* **connectors:** helm_registry keyless OCI ECR — in-cluster token refresh ([#1185](https://github.com/alethialabs-io/alethialabs/issues/1185)) ([#1303](https://github.com/alethialabs-io/alethialabs/issues/1303)) ([409e2b8](https://github.com/alethialabs-io/alethialabs/commit/409e2b8ab472b14a624ab97dc392f1cf868e160e))
* **fabric:** activate azure namespace placement — federated-identity per-namespace provisioner ([#1408](https://github.com/alethialabs-io/alethialabs/issues/1408)) ([7c56870](https://github.com/alethialabs-io/alethialabs/commit/7c5687024a95b8ee4d8bbaaaa67e52d594b48737))
* **fabric:** activate gcp namespace placement — Workload-Identity per-namespace provisioner ([#1405](https://github.com/alethialabs-io/alethialabs/issues/1405)) ([e43bd0b](https://github.com/alethialabs-io/alethialabs/commit/e43bd0b3638f35c0a781653477242fe9086b888f))
* **fabric:** activate vcluster placement path + delivery renderer ([#1307](https://github.com/alethialabs-io/alethialabs/issues/1307)) ([a7de7e5](https://github.com/alethialabs-io/alethialabs/commit/a7de7e504b62cc780241e287a292c4f219588aea)), closes [#1231](https://github.com/alethialabs-io/alethialabs/issues/1231)
* **fabric:** namespace-placement keyless-mint dispatch seam ([#1013](https://github.com/alethialabs-io/alethialabs/issues/1013)) ([#1138](https://github.com/alethialabs-io/alethialabs/issues/1138)) ([5b870e8](https://github.com/alethialabs-io/alethialabs/commit/5b870e8ea90ea8f4e7b29250c3f3508a967f89bd))
* **fabric:** per-namespace cloud identity (AWS IRSA) for namespace placement (Closes [#957](https://github.com/alethialabs-io/alethialabs/issues/957)) ([#1029](https://github.com/alethialabs-io/alethialabs/issues/1029)) ([3cc73a7](https://github.com/alethialabs-io/alethialabs/commit/3cc73a7a62b2e5d1840ae08da9d46e664caa4635))
* **fabric:** runner-injected kube-conn seam + activate gcp & azure vcluster placement ([#1392](https://github.com/alethialabs-io/alethialabs/issues/1392)) ([03ca029](https://github.com/alethialabs-io/alethialabs/commit/03ca0290064c674a249cd1428cf1964197a14bb2))
* **fabric:** vcluster provisioner seam — helm-create + exportKubeConfig ([#960](https://github.com/alethialabs-io/alethialabs/issues/960)) ([#1239](https://github.com/alethialabs-io/alethialabs/issues/1239)) ([c16dc75](https://github.com/alethialabs-io/alethialabs/commit/c16dc75e16974fd892b202c5d9bc6cec8f590633))
* **keyless:** couple the three alethia_app literals so they cannot drift silently ([#1552](https://github.com/alethialabs-io/alethialabs/issues/1552)) ([#1554](https://github.com/alethialabs-io/alethialabs/issues/1554)) ([5d85383](https://github.com/alethialabs-io/alethialabs/commit/5d853837c50f671ea3ae71f9a458b5fdd2c6b647))
* **placement:** activate alibaba placement (both tiers — keyless RRSA-signed ACK + per-namespace RAM identity) ([#1431](https://github.com/alethialabs-io/alethialabs/issues/1431)) ([e3ebe7e](https://github.com/alethialabs-io/alethialabs/commit/e3ebe7e643fdf673f0fbd5f7b60f31b81255849b))
* **placement:** activate hetzner-talos placement tier (Talos-API kubeconfig from persisted talosconfig) ([#1433](https://github.com/alethialabs-io/alethialabs/issues/1433)) ([701eba9](https://github.com/alethialabs-io/alethialabs/commit/701eba9eca0aebb7dda4b16fc1a07548cd656a4d))
* **runner:** `registry-token` cross-account keyless registry refresher (B2/PR B) (Part of [#925](https://github.com/alethialabs-io/alethialabs/issues/925)) ([#1036](https://github.com/alethialabs-io/alethialabs/issues/1036)) ([fb77a43](https://github.com/alethialabs-io/alethialabs/commit/fb77a43e95c30d477342815a2bd65ee8dfc8c8dc))
* **runner:** alethia db-authproxy — in-process token mint + TLS upstream + wire splice (pg & mysql) ([#1521](https://github.com/alethialabs-io/alethialabs/issues/1521)) ([36bbad2](https://github.com/alethialabs-io/alethialabs/commit/36bbad24c6a2233a2237a59eb48ba91f9e3430fa))
* **runner:** azure-mysql keyless bootstrap SQL dialect + AAD token scope ([#1456](https://github.com/alethialabs-io/alethialabs/issues/1456)) ([1f25368](https://github.com/alethialabs-io/alethialabs/commit/1f25368b7efe66141f1604ef3151b631745a3127))
* **runner:** keyless MySQL bootstrap SQL — aws AWSAuthenticationPlugin + gcp IAM grants ([#1506](https://github.com/alethialabs-io/alethialabs/issues/1506)) ([#1541](https://github.com/alethialabs-io/alethialabs/issues/1541)) ([f1f302d](https://github.com/alethialabs-io/alethialabs/commit/f1f302db83765bb900912f14589057ead44e94ce))
* **runner:** scan BYO charts pulled from an OCI registry ([#1300](https://github.com/alethialabs-io/alethialabs/issues/1300)) ([#1313](https://github.com/alethialabs-io/alethialabs/issues/1313)) ([e18d171](https://github.com/alethialabs-io/alethialabs/commit/e18d171088f0792fc1bb4fc7a65713acc48eb6d4))


### Bug Fixes

* **core,runner:** make git clone/pull cancellable via context ([#987](https://github.com/alethialabs-io/alethialabs/issues/987)) ([#1025](https://github.com/alethialabs-io/alethialabs/issues/1025)) ([efc55fe](https://github.com/alethialabs-io/alethialabs/commit/efc55fe94aae926d15c6389dc5af73c33d6ee543))
* **e2e:** pin the project templates' providers so the nightly stops resolving live ([#1573](https://github.com/alethialabs-io/alethialabs/issues/1573)) ([6586eb5](https://github.com/alethialabs-io/alethialabs/commit/6586eb5a232ae493a4afab748f979071df4c125d))
* **infracost:** checksum-verify, timeout, and config-driven version ([#983](https://github.com/alethialabs-io/alethialabs/issues/983)) ([3eca757](https://github.com/alethialabs-io/alethialabs/commit/3eca7570bef8478b977276db57e7959edcbbc968)), closes [#946](https://github.com/alethialabs-io/alethialabs/issues/946) [#950](https://github.com/alethialabs-io/alethialabs/issues/950)
* **runner,console:** stop persisting live runner_token at rest; re-mint on update ([#945](https://github.com/alethialabs-io/alethialabs/issues/945)) ([#1014](https://github.com/alethialabs-io/alethialabs/issues/1014)) ([8d9fcb0](https://github.com/alethialabs-io/alethialabs/commit/8d9fcb04be5d886e59ce0ec10fa8b0f2add4edb4))
* **runner:** ActivateTokenCloud restores a pre-existing token on cleanup ([#988](https://github.com/alethialabs-io/alethialabs/issues/988)) ([#1020](https://github.com/alethialabs-io/alethialabs/issues/1020)) ([f7cb0a7](https://github.com/alethialabs-io/alethialabs/commit/f7cb0a78cdd11829309ae8af984440574641241b))
* **runner:** cross-compile the runner image for its target arch (multi-arch build bug) ([#1052](https://github.com/alethialabs-io/alethialabs/issues/1052)) ([17ab6d9](https://github.com/alethialabs-io/alethialabs/commit/17ab6d901481942b8849780a89e03adf80896962)), closes [#1050](https://github.com/alethialabs-io/alethialabs/issues/1050)
* **runner:** derive CloudAccountID from ambient env in the self-operator path ([#1190](https://github.com/alethialabs-io/alethialabs/issues/1190)) ([d5791ef](https://github.com/alethialabs-io/alethialabs/commit/d5791ef9f877d3ee7141f5fe1c60f8378487b4a1))
* **runner:** fail the audit job when the verify verdict can't persist ([#991](https://github.com/alethialabs-io/alethialabs/issues/991)) ([cd2950c](https://github.com/alethialabs-io/alethialabs/commit/cd2950c7bf1a4a25de936b7e2d6d6a493495620d)), closes [#986](https://github.com/alethialabs-io/alethialabs/issues/986)
* **runner:** nil-guard resolveAccountID ([#989](https://github.com/alethialabs-io/alethialabs/issues/989)) ([#1018](https://github.com/alethialabs-io/alethialabs/issues/1018)) ([d052776](https://github.com/alethialabs-io/alethialabs/commit/d05277650dca237a1e421e3c95e991e420750016))
* **runner:** set X-Amz-Expires on the EKS presigned token ([#1040](https://github.com/alethialabs-io/alethialabs/issues/1040)) ([#1209](https://github.com/alethialabs-io/alethialabs/issues/1209)) ([85ccd39](https://github.com/alethialabs-io/alethialabs/commit/85ccd39dfe94557bb745d9b7963d0a61f5b7c556))
* **runner:** single config-driven tofu version + panic-safe id truncation ([#964](https://github.com/alethialabs-io/alethialabs/issues/964)) ([977396c](https://github.com/alethialabs-io/alethialabs/commit/977396ce5f00d0b51e0e136fe9a7477b2890f3bf)), closes [#947](https://github.com/alethialabs-io/alethialabs/issues/947) [#949](https://github.com/alethialabs-io/alethialabs/issues/949)
* **runner:** StreamWake reuses the configured transport + gets an idle deadline ([#953](https://github.com/alethialabs-io/alethialabs/issues/953)) ([#1024](https://github.com/alethialabs-io/alethialabs/issues/1024)) ([d29cee5](https://github.com/alethialabs-io/alethialabs/commit/d29cee50212a71f971ddd3beb47ccf1cf6ac4ad4))
* **security:** write secret-bearing files owner-only (0600) ([#961](https://github.com/alethialabs-io/alethialabs/issues/961)) ([e684a6a](https://github.com/alethialabs-io/alethialabs/commit/e684a6a0f034c3c84abfdbc371d773333e860a12))

## [0.2.0](https://github.com/alethialabs-io/alethialabs/compare/runner-v0.1.0...runner-v0.2.0) (2026-07-19)


### Features

* **addons:** W4.5 — secret knobs render to a runner-seeded k8s Secret, never the manifest (Closes [#640](https://github.com/alethialabs-io/alethialabs/issues/640)) ([#656](https://github.com/alethialabs-io/alethialabs/issues/656)) ([ea3a718](https://github.com/alethialabs-io/alethialabs/commit/ea3a718fe0e0ea74f0d4da9443bef6a37933c14a))
* **breakglass:** audited, gated, blast-radius-bounded privileged recovery backend + CLI ([#364](https://github.com/alethialabs-io/alethialabs/issues/364)) ([d001598](https://github.com/alethialabs-io/alethialabs/commit/d001598b293bdf75190d54ed719ee29b61fd6e8e))
* **byo-iac:** deploy-time binding resolution + bind-sheet UI for BYO-IaC targets ([#687](https://github.com/alethialabs-io/alethialabs/issues/687), [#823](https://github.com/alethialabs-io/alethialabs/issues/823)) ([#824](https://github.com/alethialabs-io/alethialabs/issues/824)) ([6c67392](https://github.com/alethialabs-io/alethialabs/commit/6c673920dd5e94048b69c82f2899d3cd5ec7a85f))
* **canvas:** a BYO-IaC environment reads as an architecture (W8) ([#527](https://github.com/alethialabs-io/alethialabs/issues/527)) ([b913323](https://github.com/alethialabs-io/alethialabs/commit/b9133230eb38c0d6cc4bfb7ee699985c1fe9d461))
* **connectors:** four-cloud OIDC-only + cloud-shell parity (AWS/Azure/Aliyun ↔ GCP) ([7e8caac](https://github.com/alethialabs-io/alethialabs/commit/7e8caac969c7a27fabf7ab3e3ac6f7203090b7ea))
* **connectors:** four-cloud OIDC-only + cloud-shell parity (AWS/Azure/Aliyun ↔ GCP) ([a50d9ab](https://github.com/alethialabs-io/alethialabs/commit/a50d9abe08a2aba4b64adffcc2e8683b4ff51e62))
* **db:** add PROBE_CLUSTER job kind + environment_probes history table (BYOC B2.1) ([#449](https://github.com/alethialabs-io/alethialabs/issues/449)) ([c7e6732](https://github.com/alethialabs-io/alethialabs/commit/c7e6732957b8e4fa7d7c7fcf3829523e65095023))
* **e2e/aws:** pre-apply cost ceiling + stale-cluster preflight + single-NAT (BYOC A1.4) ([3565daf](https://github.com/alethialabs-io/alethialabs/commit/3565daf08bad75758b8ab21dc309a7a79cc04680))
* **e2e/aws:** pre-apply cost ceiling + stale-cluster preflight + single-NAT (BYOC A1.4) ([605483c](https://github.com/alethialabs-io/alethialabs/commit/605483c724e9e0314da9c9275dc4cc4ea600a5fd))
* **hetzner:** surface in-cluster data-service endpoints + credential refs (FT-2) ([#511](https://github.com/alethialabs-io/alethialabs/issues/511)) ([4e18b67](https://github.com/alethialabs-io/alethialabs/commit/4e18b67b95c7f6f4741cfb528b8e19223984c777))
* **keyless:** per-cloud keyless DB credential auth — GCP Cloud SQL IAM / Azure Entra ([#722](https://github.com/alethialabs-io/alethialabs/issues/722)) ([#766](https://github.com/alethialabs-io/alethialabs/issues/766)) ([394ab3c](https://github.com/alethialabs-io/alethialabs/commit/394ab3cf282d1fbf36e99e76ebc24817855b84a7))
* **observability:** OpenTelemetry traces + metrics on the traceparent substrate ([#346](https://github.com/alethialabs-io/alethialabs/issues/346)) ([cf8caf8](https://github.com/alethialabs-io/alethialabs/commit/cf8caf8595900dfb10657a6756849d5c077b7708))
* **observability:** self-hosted error tracking (Sentry SDK → GlitchTip, env-gated) ([#362](https://github.com/alethialabs-io/alethialabs/issues/362)) ([594a4ce](https://github.com/alethialabs-io/alethialabs/commit/594a4cefbccba21ecb00d3dd5411c387c0f2a460))
* **runner:** detect and repair apply-orphaned resources — a failed apply could permanently wedge an environment ([#526](https://github.com/alethialabs-io/alethialabs/issues/526)) ([#543](https://github.com/alethialabs-io/alethialabs/issues/543)) ([8c04139](https://github.com/alethialabs-io/alethialabs/commit/8c0413988641862ca5236dea4b8cf8ab5347de1b))
* **runner:** executeBuild — schedule in-cluster kaniko builds, capture digests (Closes [#588](https://github.com/alethialabs-io/alethialabs/issues/588)) ([#606](https://github.com/alethialabs-io/alethialabs/issues/606)) ([0939afc](https://github.com/alethialabs-io/alethialabs/commit/0939afc9578afd0e7a38b709c8467e5902877200))
* **scanner:** W5 Path A seam [#0](https://github.com/alethialabs-io/alethialabs/issues/0) — describe BYO chart workloads ([#648](https://github.com/alethialabs-io/alethialabs/issues/648)) ([#663](https://github.com/alethialabs-io/alethialabs/issues/663)) ([a5ebaa7](https://github.com/alethialabs-io/alethialabs/commit/a5ebaa7d0861fc8be8252e964ecdb91ad5aea7a5))
* **services:** W2 [#0](https://github.com/alethialabs-io/alethialabs/issues/0) seam — resolved_image output field + BUILD job kind + result contract ([#597](https://github.com/alethialabs-io/alethialabs/issues/597)) ([73650f4](https://github.com/alethialabs-io/alethialabs/commit/73650f4116e7857ac23c2d1ece400fbda0ef653a))
* surface GitOps/ArgoCD status — Deploy tab, canvas badges, cluster card (Closes [#574](https://github.com/alethialabs-io/alethialabs/issues/574)) ([#642](https://github.com/alethialabs-io/alethialabs/issues/642)) ([190fd29](https://github.com/alethialabs-io/alethialabs/commit/190fd29b71d08cab4f7c4a536adb78c88b7c18d4))


### Bug Fixes

* **ci:** make Go modules tidy standalone + fix the CLI mirror sync ([#851](https://github.com/alethialabs-io/alethialabs/issues/851)) ([65c7406](https://github.com/alethialabs-io/alethialabs/commit/65c74067762c2c26002181c8d6c7dc973d5e4470))
* **runner:** flag orphan_risk on non-cancel mid-apply interruption (audit [#8](https://github.com/alethialabs-io/alethialabs/issues/8)) ([#396](https://github.com/alethialabs-io/alethialabs/issues/396)) ([8a706df](https://github.com/alethialabs-io/alethialabs/commit/8a706df2a79f5c0a479af984ec9d88aca61c416c))
* **runner:** resolve BYO chart git tokens per-repo, not once per job ([#468](https://github.com/alethialabs-io/alethialabs/issues/468)) ([1a9549d](https://github.com/alethialabs-io/alethialabs/commit/1a9549da70b3bbb7da4bb597c26d15b850bc68c6))
* **runner:** un-break dev — executeBuild now uses the canonical imagebuild renderer ([#611](https://github.com/alethialabs-io/alethialabs/issues/611)) ([7b84b52](https://github.com/alethialabs-io/alethialabs/commit/7b84b52518bdc4dd758d556d56cca699a9f2c59d))
* **runner:** wire the PROBE_CLUSTER executor — every probe job was failing ([#528](https://github.com/alethialabs-io/alethialabs/issues/528)) ([#533](https://github.com/alethialabs-io/alethialabs/issues/533)) ([6998054](https://github.com/alethialabs-io/alethialabs/commit/69980549a330858b949eb2f6529e5acf71b23fa6))
* **secrets:** stop AWS generated secret values leaking into execution_metadata (audit P1) ([#393](https://github.com/alethialabs-io/alethialabs/issues/393)) ([07a1c72](https://github.com/alethialabs-io/alethialabs/commit/07a1c72464507e060d70e02d345cae58ed066022))
* **security:** stop persisting argocd admin password in execution_metadata ([#427](https://github.com/alethialabs-io/alethialabs/issues/427)) ([7d086ab](https://github.com/alethialabs-io/alethialabs/commit/7d086abb5ef25c8228c40e0a5aff46614348b399))
