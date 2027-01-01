# Changelog

## [0.24.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.23.0...cli-v0.24.0) (2027-01-01)


### Features

* **cli:** login never blocks an agent's shell; one confirmation for an agent's apply; agents docs match the code ([#10764](https://github.com/alethialabs-io/alethialabs/issues/10764)) ([1b72361](https://github.com/alethialabs-io/alethialabs/commit/1b723616e92a4186fa7d95318709b47c2d565dec))
* **clusters:** the version shown is the version running ([#10792](https://github.com/alethialabs-io/alethialabs/issues/10792)) ([4686955](https://github.com/alethialabs-io/alethialabs/commit/46869556128d6c6ab11d8641fd2a090ef6b25b46))
* **settings:** Settings › Agents to the approved 2026-12-31 design, and a read-only alethia agent policy ([#10753](https://github.com/alethialabs-io/alethialabs/issues/10753)) ([7b123b6](https://github.com/alethialabs-io/alethialabs/commit/7b123b6d8856cb242d79e3d160c2dc0fcf2f280b))

## [0.23.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.22.1...cli-v0.23.0) (2026-12-31)


### Features

* **access:** narrowing access writes work on every plan ([#10502](https://github.com/alethialabs-io/alethialabs/issues/10502)) ([d081ef5](https://github.com/alethialabs-io/alethialabs/commit/d081ef594be90f3ee0227128374405ce67e29143))
* **alerts:** alerts with a lifecycle — 0223, every catalogue signal raises and resolves, triage, reminders, recommended rules, and the reads ([#10191](https://github.com/alethialabs-io/alethialabs/issues/10191)) ([518c45b](https://github.com/alethialabs-io/alethialabs/commit/518c45bf7478480592ea992229a3a436caa9df67))
* **alerts:** alethia alerts activity lists the delivery history, read-only ([#10284](https://github.com/alethialabs-io/alethialabs/issues/10284)) ([1c3d7f3](https://github.com/alethialabs-io/alethialabs/commit/1c3d7f3d17c1f40710ba8ff26383fae0d149e975))
* **alerts:** incident.io as an on-call destination ([#10256](https://github.com/alethialabs-io/alethialabs/issues/10256)) ([903a099](https://github.com/alethialabs-io/alethialabs/commit/903a0996434c931ea37942a205fd4812e8425449))
* **authz:** durable tuple repair; role trims report propagating ([#10532](https://github.com/alethialabs-io/alethialabs/issues/10532)) ([98d5bfe](https://github.com/alethialabs-io/alethialabs/commit/98d5bfe165953843ca8873f6e117f2618e367082))
* **authz:** member and team flows keep and guard deny grants ([#10533](https://github.com/alethialabs-io/alethialabs/issues/10533)) ([d80a63f](https://github.com/alethialabs-io/alethialabs/commit/d80a63f2aa755f95f48f7a8064545852d6fd36fd))
* **authz:** repair team membership and hierarchy edges; park failing repairs; operator alert; CLI json state ([#10547](https://github.com/alethialabs-io/alethialabs/issues/10547)) ([f4c2bd5](https://github.com/alethialabs-io/alethialabs/commit/f4c2bd59a17fb3280e525a18e1cedd0b3a150b81))
* **cli,mcp:** `alethia jobs rerun` — the Jobs page's Re-plan from the terminal and agents ([#10318](https://github.com/alethialabs-io/alethialabs/issues/10318)) ([f2383cb](https://github.com/alethialabs-io/alethialabs/commit/f2383cb0c91b3aa5be1fd4164d68f0cfcee4ee41))
* **cli,mcp:** `jobs get` shows the job's chain, lineage and approval request ([#10317](https://github.com/alethialabs-io/alethialabs/issues/10317)) ([fc933b3](https://github.com/alethialabs-io/alethialabs/commit/fc933b3be954040d71cde34435dc204041349776))
* **cli,mcp:** list and read approval requests — deciding stays in the console ([#10066](https://github.com/alethialabs-io/alethialabs/issues/10066)) ([0fe0e64](https://github.com/alethialabs-io/alethialabs/commit/0fe0e64e1a398eebce6c387dd5cd222c520241b5))
* **cli,mcp:** list the jobs that need attention, and the drift checks that found drift ([#10316](https://github.com/alethialabs-io/alethialabs/issues/10316)) ([d8b541e](https://github.com/alethialabs-io/alethialabs/commit/d8b541e73ef5959fda6aab009148e007cd4221f0))
* **cli:** `verify list` and `verify exceptions` — the Evidence page from the terminal, read-only ([#10321](https://github.com/alethialabs-io/alethialabs/issues/10321)) ([ee81247](https://github.com/alethialabs-io/alethialabs/commit/ee81247cd3e58a1268bbd58ccd4e8bfeaaf75867))
* **cli:** alethia project create --template and --from-scan ([#10520](https://github.com/alethialabs-io/alethialabs/issues/10520)) ([ceb701d](https://github.com/alethialabs-io/alethialabs/commit/ceb701d46016d65752e0014b4e1e0d1477aad634))
* **cli:** channel types follow the console, server-generated webhook signing secret, alert throttle ([#10096](https://github.com/alethialabs-io/alethialabs/issues/10096)) ([fdd3e5b](https://github.com/alethialabs-io/alethialabs/commit/fdd3e5b7888e986dbb019ce72b7f0e327676fe51))
* **cli:** connector connect, rename and disconnect, and agent connections list and revoke ([#10071](https://github.com/alethialabs-io/alethialabs/issues/10071)) ([4c64802](https://github.com/alethialabs-io/alethialabs/commit/4c648020fd6012d9e81139b51e62d7156b98beb0))
* **cli:** connector list shows every connection with its state; connector show ([#10065](https://github.com/alethialabs-io/alethialabs/issues/10065)) ([c37311a](https://github.com/alethialabs-io/alethialabs/commit/c37311ae734a137cd8c229ae21b1aa1b3a41b05d))
* **cloud:** civo provisioning template + provider — managed Kubernetes, hidden until a floor proof ([#10058](https://github.com/alethialabs-io/alethialabs/issues/10058)) ([0a3b1ff](https://github.com/alethialabs-io/alethialabs/commit/0a3b1ffd216d86376b5db3ddaa7fc9438e33afaf))
* **connectors:** a last-PASSED verification time beside last-checked (migration 0226) ([#10434](https://github.com/alethialabs-io/alethialabs/issues/10434)) ([89eed83](https://github.com/alethialabs-io/alethialabs/commit/89eed8381b09680370603444895e7d729381eee8))
* **names:** new project slugs, name rule and slug-derived names, TS and Go together ([#10464](https://github.com/alethialabs-io/alethialabs/issues/10464)) ([06c4005](https://github.com/alethialabs-io/alethialabs/commit/06c4005383c13124c9f3cd85a6b90fdd8e56000b))
* **runners:** rotate a registered runner's token ([#10302](https://github.com/alethialabs-io/alethialabs/issues/10302)) ([de27a85](https://github.com/alethialabs-io/alethialabs/commit/de27a853e1a5041df7b4d3aca9cb046d9b75a68b))
* **runners:** the wake stream re-checks the runner's token on each heartbeat ([#10320](https://github.com/alethialabs-io/alethialabs/issues/10320)) ([6909a64](https://github.com/alethialabs-io/alethialabs/commit/6909a64eed9767936a8b45e36b19b2446463246c))
* **verify:** check a receipt file without signing in, against published platform keys ([#10565](https://github.com/alethialabs-io/alethialabs/issues/10565)) ([8417717](https://github.com/alethialabs-io/alethialabs/commit/8417717ed492d3db5e4eb226df218776b6f5abe1))


### Bug Fixes

* **access,usage:** say what a deny does, and offer free self-hosted minutes only where the plan has own runners ([#10607](https://github.com/alethialabs-io/alethialabs/issues/10607)) ([aedecf7](https://github.com/alethialabs-io/alethialabs/commit/aedecf7dbf52a02c71e8b8ecace813dc4db398d8))
* **cli:** cluster list and get report the cluster's own environment and region ([#10291](https://github.com/alethialabs-io/alethialabs/issues/10291)) ([5059cec](https://github.com/alethialabs-io/alethialabs/commit/5059cec83746f27ca50fcadc631d60723c6cc248))
* **connectors:** retire the unfinished cloud event forwarder until it has per-connection credentials ([#10592](https://github.com/alethialabs-io/alethialabs/issues/10592)) ([fe6b862](https://github.com/alethialabs-io/alethialabs/commit/fe6b8628682caa27313f03e351a67e6a10e5dbaf))

## [0.22.1](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.22.0...cli-v0.22.1) (2026-12-24)


### Bug Fixes

* **alibaba:** encrypt ACK Secrets under a named KMS key — Alibaba allows one default key per region ([#9899](https://github.com/alethialabs-io/alethialabs/issues/9899)) ([c62cf01](https://github.com/alethialabs-io/alethialabs/commit/c62cf017a0c831aed92fddb23851872be96b2290))
* **cli:** alethia connector alibaba --terraform defaults to eu-central-1, not cn-hangzhou ([#9939](https://github.com/alethialabs-io/alethialabs/issues/9939)) ([fa8d1c0](https://github.com/alethialabs-io/alethialabs/commit/fa8d1c0fbcb3063c181ae276773b9f09de47d072))
* **connectors:** a GCP setup re-run updates the provider's issuer and audience ([#9931](https://github.com/alethialabs-io/alethialabs/issues/9931)) ([420385c](https://github.com/alethialabs-io/alethialabs/commit/420385c771c62e69ce56c25ff2b03236d1b6af45))
* **connectors:** Alibaba links go to the international site, and the connect sheet and docs say what the setup needs ([#9928](https://github.com/alethialabs-io/alethialabs/issues/9928)) ([5a6dde3](https://github.com/alethialabs-io/alethialabs/commit/5a6dde340720c2561ed5a1add6b474d168275eaa))
* **connectors:** setup scripts require an https issuer ([#9937](https://github.com/alethialabs-io/alethialabs/issues/9937)) ([ac18fb7](https://github.com/alethialabs-io/alethialabs/commit/ac18fb707094bdc950b4cb9d5e153bbd2e8d7bef))
* **connectors:** the Alibaba setup activates ACK and creates its service roles; a deploy is refused before spend when they are missing ([#9912](https://github.com/alethialabs-io/alethialabs/issues/9912)) ([f309297](https://github.com/alethialabs-io/alethialabs/commit/f3092972df91d44ad4087e89a71d997f63b3fa51))
* **connectors:** the GCP setup undeletes a soft-deleted workload identity pool and provider ([#9940](https://github.com/alethialabs-io/alethialabs/issues/9940)) ([ea17c81](https://github.com/alethialabs-io/alethialabs/commit/ea17c81b0168f419fe2e33ea1b041699455589b7))

## [0.22.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.21.0...cli-v0.22.0) (2026-12-23)


### Features

* **azure:** resource-group-scoped connector mode — role on one group, nothing subscription-wide but a read-only catalog role ([#9802](https://github.com/alethialabs-io/alethialabs/issues/9802)) ([4033559](https://github.com/alethialabs-io/alethialabs/commit/403355908f116ac22286891b1b8860ac6c2d9ac6))
* **azure:** the connector identity cannot change its own trust (own group + ReadOnly lock + finding); CLI --resource-group ([#9809](https://github.com/alethialabs-io/alethialabs/issues/9809)) ([6a4e176](https://github.com/alethialabs-io/alethialabs/commit/6a4e1763e919c6298d1bf24e862a60bffe349e4b))
* **connector scripts:** --pair sends the created ids back to the open connect sheet ([#9877](https://github.com/alethialabs-io/alethialabs/issues/9877)) ([5a8ea0f](https://github.com/alethialabs-io/alethialabs/commit/5a8ea0fc5f098f306a5448a6c6b77480386604fc))
* **connector:** short get.alethialabs.io setup command and modern setup-script output ([#9819](https://github.com/alethialabs-io/alethialabs/issues/9819)) ([6f32ec9](https://github.com/alethialabs-io/alethialabs/commit/6f32ec9ddd0ae4a8f5bfd7eae4569c84d08fb1d5))
* **connectors:** pairing is on the Activity log; AWS and Alibaba refuse ids from another account ([#9883](https://github.com/alethialabs-io/alethialabs/issues/9883)) ([d8c1873](https://github.com/alethialabs-io/alethialabs/commit/d8c1873bdf1cff6b0715f07affae07fa786cd543))
* **console:** connect sheets show the one-line get.alethialabs.io setup command ([#9820](https://github.com/alethialabs-io/alethialabs/issues/9820)) ([2b27034](https://github.com/alethialabs-io/alethialabs/commit/2b2703492b779cd4eb1a3e2e52a80e6be25f5279))


### Bug Fixes

* **azure:** resource-group-scoped deploys run in their group; setup confines a re-used identity; preflight refuses an unconfined one ([#9824](https://github.com/alethialabs-io/alethialabs/issues/9824)) ([23fbfb0](https://github.com/alethialabs-io/alethialabs/commit/23fbfb0e814e4f47137251d472aeb1032b871f0b))

## [0.21.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.20.1...cli-v0.21.0) (2026-12-22)


### Features

* **connectors:** connector identity: per-organization workload subject (tenant-scoped federation) ([#9659](https://github.com/alethialabs-io/alethialabs/issues/9659)) ([9998b5c](https://github.com/alethialabs-io/alethialabs/commit/9998b5c221c1c17b61bc2d437193274a30d78c3c))


### Bug Fixes

* **connector:** version the Alibaba permission set and refuse a stale RAM role before plan and deploy ([#9723](https://github.com/alethialabs-io/alethialabs/issues/9723)) ([8de36c1](https://github.com/alethialabs-io/alethialabs/commit/8de36c1722600f346027a782af31529f5f0c02d5))
* **connector:** version the AWS permission set and refuse a stale role before plan and deploy ([#9663](https://github.com/alethialabs-io/alethialabs/issues/9663)) ([87d1856](https://github.com/alethialabs-io/alethialabs/commit/87d18564f363c88cd0703b701ce8790f1721a2c3))
* **connector:** version the Azure permission set and refuse a stale managed identity before plan and deploy ([#9703](https://github.com/alethialabs-io/alethialabs/issues/9703)) ([8c2c7b5](https://github.com/alethialabs-io/alethialabs/commit/8c2c7b517c9fe5aaf16c9732856f6e0912a83cf2))
* **connector:** version the GCP permission set and refuse a stale service account before plan and deploy ([#9688](https://github.com/alethialabs-io/alethialabs/issues/9688)) ([ca9e606](https://github.com/alethialabs-io/alethialabs/commit/ca9e6066784fe17aac1b8f2dedcaed8b41e28ec3))

## [0.20.1](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.20.0...cli-v0.20.1) (2026-12-21)


### Bug Fixes

* **templates:** aws subnet lists keep a plan-known length, so a fresh stack with a cache plans ([#9628](https://github.com/alethialabs-io/alethialabs/issues/9628)) ([cfff410](https://github.com/alethialabs-io/alethialabs/commit/cfff410f9e51262129120b910882d80c8e58d071)), refs [#9626](https://github.com/alethialabs-io/alethialabs/issues/9626)

## [0.20.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.19.0...cli-v0.20.0) (2026-12-17)


### Features

* **cli:** PX-L3 CLI matrix — generated cases for all 183 runnable commands, both substrates ([#9460](https://github.com/alethialabs-io/alethialabs/issues/9460)) ([f007da4](https://github.com/alethialabs-io/alethialabs/commit/f007da43bd6d2f2b7b812ed45f356b2d20a581c2))
* **exercise:** product-exercise seams — inventory + drift check, perf-budgets.yaml, findings ledger, alethia mcp -o json ([#9414](https://github.com/alethialabs-io/alethialabs/issues/9414)) ([a4d4a48](https://github.com/alethialabs-io/alethialabs/commit/a4d4a48f9b6b3d3a67786d0ab2a6fb316ed12d71))


### Bug Fixes

* **cli:** a success answer without its record is refused, not a nil-pointer panic ([#9472](https://github.com/alethialabs-io/alethialabs/issues/9472)) ([7c14272](https://github.com/alethialabs-io/alethialabs/commit/7c14272f5c32ab56f70062e4317f979570c05d1c)), refs [#9464](https://github.com/alethialabs-io/alethialabs/issues/9464)

## [0.19.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.18.0...cli-v0.19.0) (2026-12-15)


### Features

* **catalog:** offer Alibaba Cloud in the beta again; the scheduled Alibaba leg stays unarmed ([#9256](https://github.com/alethialabs-io/alethialabs/issues/9256)) ([42afadd](https://github.com/alethialabs-io/alethialabs/commit/42afadd535afb8f0e743b5bbe2a834d1f6cf3995))


### Bug Fixes

* **alibaba:** connect verification sends the Timestamp STS requires; the setup script can be re-run ([#9295](https://github.com/alethialabs-io/alethialabs/issues/9295)) ([91f9ac0](https://github.com/alethialabs-io/alethialabs/commit/91f9ac00ac58db2174283286b40be4f58e559733))
* **connector:** the Azure setup script's role matches main.tf, and both may read a deleted vault before purging it ([#9280](https://github.com/alethialabs-io/alethialabs/issues/9280)) ([173cc88](https://github.com/alethialabs-io/alethialabs/commit/173cc886b48d1a027276104a729d65a72d5d4a1a))

## [0.18.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.17.0...cli-v0.18.0) (2026-12-09)


### Features

* **tofu:** engine resolver — pin, .opentofu-version, required_version, default, then the ratchet (IAC-P2d) ([#9174](https://github.com/alethialabs-io/alethialabs/issues/9174)) ([38c20bb](https://github.com/alethialabs-io/alethialabs/commit/38c20bbbabca5dec8a6051d09affd50d586bb7b9))

## [0.17.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.16.1...cli-v0.17.0) (2026-12-09)


### Features

* **verify:** the signed receipt records the requested and the running OpenTofu engine (IAC-P0e) ([#9093](https://github.com/alethialabs-io/alethialabs/issues/9093)) ([b93877e](https://github.com/alethialabs-io/alethialabs/commit/b93877e08d0b35703aae4ee02e59fb606d99fde6)), closes [#9070](https://github.com/alethialabs-io/alethialabs/issues/9070)

## [0.16.1](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.16.0...cli-v0.16.1) (2026-12-08)


### Bug Fixes

* **verify:** every receipt verifier accepts fields it does not model, so a receipt can grow (IAC-P0d) ([#9074](https://github.com/alethialabs-io/alethialabs/issues/9074)) ([37996d0](https://github.com/alethialabs-io/alethialabs/commit/37996d09bcedd2db29a6d28918823f720b0846e9))

## [0.16.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.15.0...cli-v0.16.0) (2026-12-08)


### Features

* **auth:** second factor and sign-in policy screens (EDN-E9-UI, [#8656](https://github.com/alethialabs-io/alethialabs/issues/8656)) ([#8906](https://github.com/alethialabs-io/alethialabs/issues/8906)) ([bf37493](https://github.com/alethialabs-io/alethialabs/commit/bf374938e6b93acc9344389f17582049965a4c91))
* **azure:** keyless MySQL attaches a standing, Directory-Readers server identity ([#8799](https://github.com/alethialabs-io/alethialabs/issues/8799)) ([#8883](https://github.com/alethialabs-io/alethialabs/issues/8883)) ([08a40fc](https://github.com/alethialabs-io/alethialabs/commit/08a40fcd92fd47b2ef3257bcaa8f4aeaa1107428))
* **cli,console,ee:** alethia sso create|update|delete over one provider write path ([#8361](https://github.com/alethialabs-io/alethialabs/issues/8361)) ([5c2c6f0](https://github.com/alethialabs-io/alethialabs/commit/5c2c6f073c5490af25a1e347579c37c9ff0fbab1))
* **cli,console:** alethia changes open-pr and the MCP tool open_change_pull_request ([#8489](https://github.com/alethialabs-io/alethialabs/issues/8489)) ([f53a4b3](https://github.com/alethialabs-io/alethialabs/commit/f53a4b397ed3e817dfbd2b131959e9c5ac82570a))
* **cli,console:** alethia roles update rewrites a custom role ([#8321](https://github.com/alethialabs-io/alethialabs/issues/8321)) ([37fd250](https://github.com/alethialabs-io/alethialabs/commit/37fd2509808198086609dbd721384ab1c22f8df1))
* **cli,console:** alethia teams members list|add|remove over one roster write path ([#8351](https://github.com/alethialabs-io/alethialabs/issues/8351)) ([28e8de3](https://github.com/alethialabs-io/alethialabs/commit/28e8de3249d255bc57faadcb9cbc442e6bcb1cc3))
* **cli:** SAML providers take the IdP's details or metadata, never --issuer ([#8684](https://github.com/alethialabs-io/alethialabs/issues/8684)) ([192b4a6](https://github.com/alethialabs-io/alethialabs/commit/192b4a6710df741e8c2d7611be0ad9ce3af65ecb))
* **connectors:** set up the self-hosted GitHub App from the GitHub connector, and alethia github app status (GIT-G8 2/2) ([#8723](https://github.com/alethialabs-io/alethialabs/issues/8723)) ([a4dc3ac](https://github.com/alethialabs-io/alethialabs/commit/a4dc3ace0c2cf2e7e42624975e404b2c8320e6c6))
* **deletion:** delete a project from the CLI and over MCP, by the release's rules ([#8877](https://github.com/alethialabs-io/alethialabs/issues/8877)) ([#8884](https://github.com/alethialabs-io/alethialabs/issues/8884)) ([059c831](https://github.com/alethialabs-io/alethialabs/commit/059c8310b6a5cf67511a82cc2c2dc791b6256c59))
* **deletion:** delete_blocked exits 7 with the list in the CLI, and list_delete_blockers over MCP ([#8834](https://github.com/alethialabs-io/alethialabs/issues/8834)) ([#8843](https://github.com/alethialabs-io/alethialabs/issues/8843)) ([b97788f](https://github.com/alethialabs-io/alethialabs/commit/b97788f55d0639925afb9584525669ded4033620))
* **deletion:** release an environment from the CLI and over MCP (CON-L14 5/6, [#6927](https://github.com/alethialabs-io/alethialabs/issues/6927)) ([#8829](https://github.com/alethialabs-io/alethialabs/issues/8829)) ([b021559](https://github.com/alethialabs-io/alethialabs/commit/b0215590c449067824b4f6ea5c38fa077640e6ff))
* **ee:** identity seams — ports, capability ids and module registry (EDN-S4) ([#8665](https://github.com/alethialabs-io/alethialabs/issues/8665)) ([8e432bd](https://github.com/alethialabs-io/alethialabs/commit/8e432bd10fb492fbc09ef198c6d5fcbf1021c179))
* **git:** installation-backed repository selector and CLI refusal (GIT-G3) ([#8680](https://github.com/alethialabs-io/alethialabs/issues/8680)) ([de818d5](https://github.com/alethialabs-io/alethialabs/commit/de818d556963b3615ad3a0b0502a7b8ec5686980))
* **git:** per-project pr_plan_environments — which environments plan on a pull request ([#8551](https://github.com/alethialabs-io/alethialabs/issues/8551)) ([73af200](https://github.com/alethialabs-io/alethialabs/commit/73af200076af97f0e3318d0f3fb06102a047ab20))
* **git:** re-scan a project's source repository on push and propose what its stack gained (GIT-G12) ([#8461](https://github.com/alethialabs-io/alethialabs/issues/8461)) ([9e0b16b](https://github.com/alethialabs-io/alethialabs/commit/9e0b16b9e71106bff652c5551fdb12e3ab23adc0))
* **git:** retry a failed sync, and the ui ↔ git mode switch, server side ([#8485](https://github.com/alethialabs-io/alethialabs/issues/8485)) ([#8493](https://github.com/alethialabs-io/alethialabs/issues/8493)) ([bbd1533](https://github.com/alethialabs-io/alethialabs/commit/bbd153320b90965baeed319dd74c8638c25da6dc))
* **identity:** CLI and MCP parity for audit-log streaming destinations ([#8660](https://github.com/alethialabs-io/alethialabs/issues/8660)) ([#8852](https://github.com/alethialabs-io/alethialabs/issues/8852)) ([0247939](https://github.com/alethialabs-io/alethialabs/commit/0247939641c3fa2ce63f8c7f0fef2dc33494d3c2))
* **identity:** CLI and MCP parity for IdP group mappings ([#8658](https://github.com/alethialabs-io/alethialabs/issues/8658)) ([#8820](https://github.com/alethialabs-io/alethialabs/issues/8820)) ([30de3aa](https://github.com/alethialabs-io/alethialabs/commit/30de3aa63800a8f7b8d62807a17a3cb0c21b4d81))
* **identity:** CLI and MCP parity for SCIM connections and credentials ([#8659](https://github.com/alethialabs-io/alethialabs/issues/8659)) ([#8825](https://github.com/alethialabs-io/alethialabs/issues/8825)) ([b3110ae](https://github.com/alethialabs-io/alethialabs/commit/b3110aedd5669b9a440b544a861fe03599b51d93))
* **identity:** CLI and MCP parity for the enforced SSO policy ([#8657](https://github.com/alethialabs-io/alethialabs/issues/8657)) ([#8831](https://github.com/alethialabs-io/alethialabs/issues/8831)) ([caa753e](https://github.com/alethialabs-io/alethialabs/commit/caa753e7a3a6179ed70ced1ce479c3654210422d))
* **identity:** seams for the identity CLI and MCP surface — command families, access tool group, scope rule (EDN-P0) ([#8689](https://github.com/alethialabs-io/alethialabs/issues/8689)) ([b12dba0](https://github.com/alethialabs-io/alethialabs/commit/b12dba0bdae71e14cbc2f6ecd6749199111b3781))
* **license:** alethia license status and alethia license check (EDN-E4-F1, [#8937](https://github.com/alethialabs-io/alethialabs/issues/8937)) ([#8954](https://github.com/alethialabs-io/alethialabs/issues/8954)) ([25b9828](https://github.com/alethialabs-io/alethialabs/commit/25b9828a3bf398e39b0e4cb5829ed7c03341582f))
* **proposals:** agents and the CLI read, decide and place repository proposals ([#8730](https://github.com/alethialabs-io/alethialabs/issues/8730)) ([#8819](https://github.com/alethialabs-io/alethialabs/issues/8819)) ([d527a8e](https://github.com/alethialabs-io/alethialabs/commit/d527a8e4a965f0353965b43483f8f0611ec76701))
* **scim:** the SCIM section on the SSO page — connections, show-once credentials, rotation and expiry (EDN-E7-UI, [#8652](https://github.com/alethialabs-io/alethialabs/issues/8652)) ([#8904](https://github.com/alethialabs-io/alethialabs/issues/8904)) ([01c2e22](https://github.com/alethialabs-io/alethialabs/commit/01c2e22dd3795889e8fb8e0a8111da2e0328b1f7))
* **sign-in-policy:** CLI and MCP parity for the sign-in policy ([#8661](https://github.com/alethialabs-io/alethialabs/issues/8661)) ([#8846](https://github.com/alethialabs-io/alethialabs/issues/8846)) ([91334e4](https://github.com/alethialabs-io/alethialabs/commit/91334e45c0861a4b2c63c7473b358798c1695639))
* **sign-in-policy:** name the members a tighter sign-in policy would step up ([#8848](https://github.com/alethialabs-io/alethialabs/issues/8848)) ([#8853](https://github.com/alethialabs-io/alethialabs/issues/8853)) ([b9af5c4](https://github.com/alethialabs-io/alethialabs/commit/b9af5c4462d8dab0a7c3442654bfab622d0538c3))
* **sso:** group mapping on Settings › Single sign-on, and the IdP's marks on Teams and Members (EDN-E6-UI, [#8651](https://github.com/alethialabs-io/alethialabs/issues/8651)) ([#8905](https://github.com/alethialabs-io/alethialabs/issues/8905)) ([961254a](https://github.com/alethialabs-io/alethialabs/commit/961254ac655edada8f9de3e031fd1cb7c662cfce))
* **sso:** name the members enforced SSO would lock out before it is switched on ([#8835](https://github.com/alethialabs-io/alethialabs/issues/8835)) ([#8844](https://github.com/alethialabs-io/alethialabs/issues/8844)) ([8a870f5](https://github.com/alethialabs-io/alethialabs/commit/8a870f5ab41096471f44e7731d642671dfc2195c))

## [0.15.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.14.0...cli-v0.15.0) (2026-11-29)


### Features

* **db:** git wave schema and its one migration (GIT-S1) ([#8137](https://github.com/alethialabs-io/alethialabs/issues/8137)) ([cfc74bc](https://github.com/alethialabs-io/alethialabs/commit/cfc74bc6c09395ef4177c0edaccb753148b23d3c))

## [0.14.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.13.0...cli-v0.14.0) (2026-11-27)


### Features

* **cli,console:** requests made through alethia mcp are held to the org's agent policy ([#7921](https://github.com/alethialabs-io/alethialabs/issues/7921)) ([#7931](https://github.com/alethialabs-io/alethialabs/issues/7931)) ([1c5ce57](https://github.com/alethialabs-io/alethialabs/commit/1c5ce574b2efcba4cd61fca5b4abd9f813eef647))
* **cli:** alethia mcp — the CLI as a local stdio MCP server ([#6866](https://github.com/alethialabs-io/alethialabs/issues/6866)) ([#7916](https://github.com/alethialabs-io/alethialabs/issues/7916)) ([66fb960](https://github.com/alethialabs-io/alethialabs/commit/66fb96020013f00769a9abf9e5dba43e1c754fb6))
* **cli:** generated docs reference, man pages and completions from the command registry ([#6954](https://github.com/alethialabs-io/alethialabs/issues/6954)) ([#7932](https://github.com/alethialabs-io/alethialabs/issues/7932)) ([0434639](https://github.com/alethialabs-io/alethialabs/commit/0434639f18f835a3099e49b24068a336116e8cc3))


### Bug Fixes

* **cli:** alethia mcp refuses unsupported envelope revisions with -32022 and stamps 2026-07-28 result metadata ([#7941](https://github.com/alethialabs-io/alethialabs/issues/7941)) ([#7942](https://github.com/alethialabs-io/alethialabs/issues/7942)) ([e0ea5b2](https://github.com/alethialabs-io/alethialabs/commit/e0ea5b25fa10c3582a69237bca22ec49da4e0637))

## [0.13.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.12.0...cli-v0.13.0) (2026-11-27)


### Features

* **cli:** project preview --destroy and a destroy approved against a destroy plan ([#7802](https://github.com/alethialabs-io/alethialabs/issues/7802)) ([1a2ce5e](https://github.com/alethialabs-io/alethialabs/commit/1a2ce5efc8f7e951e26bdd9d4c94e60f978c89b5)), closes [#7795](https://github.com/alethialabs-io/alethialabs/issues/7795)

## [0.12.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.11.1...cli-v0.12.0) (2026-11-25)


### Features

* **agents:** deploys apply the reviewed plan (AGT-S0b) ([#7410](https://github.com/alethialabs-io/alethialabs/issues/7410)) ([908cbcc](https://github.com/alethialabs-io/alethialabs/commit/908cbcc9279b59ab532ce9db105f945960294151))
* **cli:** approval-aware deploy, destroy, apply and up; agent setup; approve (AGT-L7) ([#7475](https://github.com/alethialabs-io/alethialabs/issues/7475)) ([6a42b04](https://github.com/alethialabs-io/alethialabs/commit/6a42b04e4ba6454a9ec78846ec150667716a9f7e)), closes [#6934](https://github.com/alethialabs-io/alethialabs/issues/6934)

## [0.11.1](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.11.0...cli-v0.11.1) (2026-11-23)


### Bug Fixes

* **cli:** fleet set picker documented and pinned to the offered clouds; Azure setup comment names the managed identity ([#7312](https://github.com/alethialabs-io/alethialabs/issues/7312)) ([aebeba2](https://github.com/alethialabs-io/alethialabs/commit/aebeba2c8263092edf33b37ef7f9b4ec5745ac52)), closes [#7311](https://github.com/alethialabs-io/alethialabs/issues/7311)
* **connector:** grant iam:TagPolicy, UntagPolicy and ListPolicyTags to the AWS provisioner role ([#7289](https://github.com/alethialabs-io/alethialabs/issues/7289)) ([c402bc1](https://github.com/alethialabs-io/alethialabs/commit/c402bc16cc70d1157564be05c597ca1ab308b463))

## [0.11.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.10.0...cli-v0.11.0) (2026-11-22)


### Features

* **cli:** --debug prints the API request log, every request names the CLI build ([#6996](https://github.com/alethialabs-io/alethialabs/issues/6996)) ([#7097](https://github.com/alethialabs-io/alethialabs/issues/7097)) ([d73347f](https://github.com/alethialabs-io/alethialabs/commit/d73347f9b7144e80a3dd22610515648f0afc5e23))
* **cli:** a command registry, grouped help and capability switches ([#6845](https://github.com/alethialabs-io/alethialabs/issues/6845)) ([#6979](https://github.com/alethialabs-io/alethialabs/issues/6979)) ([69d67a9](https://github.com/alethialabs-io/alethialabs/commit/69d67a937f4276323da033b14c339709dfe5683a))
* **cli:** dynamic shell completion for project, environment, runner, cluster and org names ([#6858](https://github.com/alethialabs-io/alethialabs/issues/6858)) ([#7084](https://github.com/alethialabs-io/alethialabs/issues/7084)) ([14d020a](https://github.com/alethialabs-io/alethialabs/commit/14d020a74922f8b7d46930a684b1a71806ce238a))
* **cli:** fleet set takes --dry-run and reports the request it would send ([#7109](https://github.com/alethialabs-io/alethialabs/issues/7109)) ([#7112](https://github.com/alethialabs-io/alethialabs/issues/7112)) ([b3d03ae](https://github.com/alethialabs-io/alethialabs/commit/b3d03ae90f74a08e21d604b0e3a5aa2dfc32723d))
* **cli:** jobs, clusters and verify report through one writer with typed exits ([#6850](https://github.com/alethialabs-io/alethialabs/issues/6850)) ([#7020](https://github.com/alethialabs-io/alethialabs/issues/7020)) ([21922b5](https://github.com/alethialabs-io/alethialabs/commit/21922b5e430a1184a29062e973c30e9e233ae5ab))
* **cli:** keep the sign-in in the system keychain, add auth status, and finish login, logout and whoami ([#6856](https://github.com/alethialabs-io/alethialabs/issues/6856)) ([#7034](https://github.com/alethialabs-io/alethialabs/issues/7034)) ([50a0a9d](https://github.com/alethialabs-io/alethialabs/commit/50a0a9db9affcc0b5d13bd30b409242e8568dd73))
* **cli:** one output writer, resolved modes and a typed job wait ([#6844](https://github.com/alethialabs-io/alethialabs/issues/6844)) ([#6961](https://github.com/alethialabs-io/alethialabs/issues/6961)) ([3d7b90c](https://github.com/alethialabs-io/alethialabs/commit/3d7b90cbbbf4c3b365f33a7cad6751184560f7ea))
* **cli:** ops is listed only behind ALETHIA_OPS, its two inert verbs never, and every verb reports through one writer ([#6853](https://github.com/alethialabs-io/alethialabs/issues/6853)) ([#7083](https://github.com/alethialabs-io/alethialabs/issues/7083)) ([6d5819b](https://github.com/alethialabs-io/alethialabs/commit/6d5819b343b75ef7a2c2bd17171b9f8c58d25742))
* **cli:** the clouds family reports through one result shape and names only offered clouds ([#6848](https://github.com/alethialabs-io/alethialabs/issues/6848)) ([#7019](https://github.com/alethialabs-io/alethialabs/issues/7019)) ([c2476b8](https://github.com/alethialabs-io/alethialabs/commit/c2476b853fddeb84201cccc92f0becc7f6587f03))
* **cli:** the first-run commands report a result, classify every refusal, and up checks for a runner ([#6846](https://github.com/alethialabs-io/alethialabs/issues/6846)) ([#7018](https://github.com/alethialabs-io/alethialabs/issues/7018)) ([35e854a](https://github.com/alethialabs-io/alethialabs/commit/35e854af5bffc7a9183c5c70bec4a80886795f77))
* **cli:** the governance family reports through one writer, with typed exits, dry runs and confirmed removals ([#6851](https://github.com/alethialabs-io/alethialabs/issues/6851)) ([#7077](https://github.com/alethialabs-io/alethialabs/issues/7077)) ([5537d5c](https://github.com/alethialabs-io/alethialabs/commit/5537d5cd506f8308d493c7de0c9ce42d088ea8f7))
* **cli:** the manifest family reports through one writer, with typed exits and a published alethia.yaml schema ([#6931](https://github.com/alethialabs-io/alethialabs/issues/6931)) ([#7062](https://github.com/alethialabs-io/alethialabs/issues/7062)) ([3b345ea](https://github.com/alethialabs-io/alethialabs/commit/3b345ea3c9052dc73d509880afa714fcfda6a3ef))
* **cli:** the project family reports through one writer with typed exits ([#6847](https://github.com/alethialabs-io/alethialabs/issues/6847)) ([#7033](https://github.com/alethialabs-io/alethialabs/issues/7033)) ([88aa6c2](https://github.com/alethialabs-io/alethialabs/commit/88aa6c2053a86feb74110af4246f895f556a1ba4))
* **cli:** the reads, BYO and add-on family reports through one writer, with typed exits ([#6852](https://github.com/alethialabs-io/alethialabs/issues/6852)) ([#7086](https://github.com/alethialabs-io/alethialabs/issues/7086)) ([8007a8c](https://github.com/alethialabs-io/alethialabs/commit/8007a8cbcbf9a6587d2bae81421007bd2dc11e8e))
* **cli:** the runners family reports through one writer, with typed exits and a first-runner path that works ([#6849](https://github.com/alethialabs-io/alethialabs/issues/6849)) ([#7060](https://github.com/alethialabs-io/alethialabs/issues/7060)) ([a6e866e](https://github.com/alethialabs-io/alethialabs/commit/a6e866e2bb701531fcf5d16b9111b6ea9757b252))
* **cli:** typed errors, one exit table and a stderr-only fatal path ([#6789](https://github.com/alethialabs-io/alethialabs/issues/6789)) ([ea30860](https://github.com/alethialabs-io/alethialabs/commit/ea30860cd8ba05c616de5485b9e74daab45b049a)), closes [#6770](https://github.com/alethialabs-io/alethialabs/issues/6770)
* **console:** remove the organization Defaults section; alethia org settings stops showing the deprecated defaults ([#7147](https://github.com/alethialabs-io/alethialabs/issues/7147)) ([#7149](https://github.com/alethialabs-io/alethialabs/issues/7149)) ([cb2c295](https://github.com/alethialabs-io/alethialabs/commit/cb2c295948b78ca004136982d055d107ab280711))


### Bug Fixes

* **cli:** name Mark as destroyed beside redeploy and tear down for a missing cluster ([#7029](https://github.com/alethialabs-io/alethialabs/issues/7029)) ([bdff479](https://github.com/alethialabs-io/alethialabs/commit/bdff47908c9422e5e81b235c210c3da3df136aea))
* **console:** show the cluster and environment status the console has actually observed ([#6736](https://github.com/alethialabs-io/alethialabs/issues/6736)) ([#6739](https://github.com/alethialabs-io/alethialabs/issues/6739)) ([2662af9](https://github.com/alethialabs-io/alethialabs/commit/2662af9c94f7512053fe5ff8506153044242a2c8))

## [0.10.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.9.0...cli-v0.10.0) (2026-11-12)


### Features

* **addons:** open a pull request that bumps a GitOps add-on's seeded chart version ([#6549](https://github.com/alethialabs-io/alethialabs/issues/6549)) ([#6618](https://github.com/alethialabs-io/alethialabs/issues/6618)) ([661d55b](https://github.com/alethialabs-io/alethialabs/commit/661d55b827b1e97c497a2d59d034e23f1737a54d))

## [0.9.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.8.0...cli-v0.9.0) (2026-11-11)


### Features

* **addons:** tell pinned and GitOps installs when the catalog moves on ([#6537](https://github.com/alethialabs-io/alethialabs/issues/6537)) ([#6550](https://github.com/alethialabs-io/alethialabs/issues/6550)) ([4b492e7](https://github.com/alethialabs-io/alethialabs/commit/4b492e786e72c21952a5f40a7ba29ece8a3de064))
* **byo-charts:** every BYO chart, git or OCI, deploys under its hardened project into a namespace of its own ([#6454](https://github.com/alethialabs-io/alethialabs/issues/6454)) ([b4aca3e](https://github.com/alethialabs-io/alethialabs/commit/b4aca3e6e16f43f968cfdf7f8505111ee81f43e2))


### Bug Fixes

* **authz:** grants reference only roles, teams and resources of their own organization ([#6226](https://github.com/alethialabs-io/alethialabs/issues/6226)) ([a287dbd](https://github.com/alethialabs-io/alethialabs/commit/a287dbdf21bf1bc58d43d49e2827aa33d1ee2187))
* **console:** job-by-id writes bind to the addressed org; CLI drift follows project visibility; signing-key uniqueness applies to verified keys ([#6238](https://github.com/alethialabs-io/alethialabs/issues/6238)) ([410dd64](https://github.com/alethialabs-io/alethialabs/commit/410dd64e309a6f09f61d3d8a331df00f212ee9d3))

## [0.8.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.7.0...cli-v0.8.0) (2026-10-17)


### Features

* **addons:** pin a catalog add-on's chart version — console, CLI, API ([#5525](https://github.com/alethialabs-io/alethialabs/issues/5525)) ([#5540](https://github.com/alethialabs-io/alethialabs/issues/5540)) ([6baf233](https://github.com/alethialabs-io/alethialabs/commit/6baf233a5076d6e9977c6c0c4f08e3a50661b6d0))
* **catalog:** the catalog is the single source of node defaults; --instance-type / --node-size on every create path ([#5266](https://github.com/alethialabs-io/alethialabs/issues/5266), [#5268](https://github.com/alethialabs-io/alethialabs/issues/5268)) ([#5290](https://github.com/alethialabs-io/alethialabs/issues/5290)) ([12d8640](https://github.com/alethialabs-io/alethialabs/commit/12d8640b0057fba0b68b94d2b23e0f76c14a6216))
* **cli,console:** alethia.yaml declares add-ons per environment — init, plan, apply ([#5528](https://github.com/alethialabs-io/alethialabs/issues/5528)) ([#5567](https://github.com/alethialabs-io/alethialabs/issues/5567)) ([a3bad99](https://github.com/alethialabs-io/alethialabs/commit/a3bad99100dcce2f9be26002e8db39f6a54e06a3))
* **cli,console:** apply changes edited fields on existing components; plan shows a field diff ([#5541](https://github.com/alethialabs-io/alethialabs/issues/5541)) ([18d2179](https://github.com/alethialabs-io/alethialabs/commit/18d21792ffba30489189bc83e9bb1560ebe98426))
* **cli:** `alethia cluster kubeconfig` and `alethia cluster token` with an on-disk credential cache ([#5320](https://github.com/alethialabs-io/alethialabs/issues/5320)) ([0b2c581](https://github.com/alethialabs-io/alethialabs/commit/0b2c581a99dd57dc964ebca5613ddb59845c7205)), closes [#5284](https://github.com/alethialabs-io/alethialabs/issues/5284)
* **cli:** alethia export writes a project as alethia.yaml; config export takes --env ([#5531](https://github.com/alethialabs-io/alethialabs/issues/5531)) ([#5580](https://github.com/alethialabs-io/alethialabs/issues/5580)) ([31c2ee4](https://github.com/alethialabs-io/alethialabs/commit/31c2ee47ef839d75530d7512ab51f65b3acded82))
* **cli:** the environments read carries lifecycle, so alethia export round-trips an ephemeral environment ([#5581](https://github.com/alethialabs-io/alethialabs/issues/5581)) ([#5588](https://github.com/alethialabs-io/alethialabs/issues/5588)) ([051eecb](https://github.com/alethialabs-io/alethialabs/commit/051eecb60f487a72efdcbba918832773618b9697))
* **cluster:** carry node_size end to end under a one-writer rule; keep a moved cluster's machine on its new cloud ([#5289](https://github.com/alethialabs-io/alethialabs/issues/5289)) ([0ec4f3e](https://github.com/alethialabs-io/alethialabs/commit/0ec4f3e8d2830c2fda0f0b985ee0f0c1e8013355))
* **clusters:** serve the kubeconfig command for every cloud from one place; print it in `cluster get` ([#5264](https://github.com/alethialabs-io/alethialabs/issues/5264)) ([70f7d8b](https://github.com/alethialabs-io/alethialabs/commit/70f7d8b1f5937558a43d6d91863e58b4f0f44a65))
* **kubeaccess:** seams contract for short-lived kubeconfig mints ([#5292](https://github.com/alethialabs-io/alethialabs/issues/5292)) ([30b07f5](https://github.com/alethialabs-io/alethialabs/commit/30b07f524567e7626fd38837f12a97e572e0d3ed))
* **kubeaccess:** the mint is every cloud's kubeconfig command; refuse shared-cluster mints up front ([#5333](https://github.com/alethialabs-io/alethialabs/issues/5333)) ([e77ffe0](https://github.com/alethialabs-io/alethialabs/commit/e77ffe043589e35fe5a29a80cb03c3ad684d6f8f))


### Bug Fixes

* **breakglass:** refuse BREAKGLASS_DEV_EMAIL in production; docs say break-glass needs alethia login ([#5503](https://github.com/alethialabs-io/alethialabs/issues/5503)) ([3726f54](https://github.com/alethialabs-io/alethialabs/commit/3726f5480b281c518dd3a416ecb1f2ddf73a8a8a))
* **cli,console:** apply refuses to overwrite a component changed since plan read it, and any update mid-provisioning ([#5551](https://github.com/alethialabs-io/alethialabs/issues/5551)) ([#5573](https://github.com/alethialabs-io/alethialabs/issues/5573)) ([109cec0](https://github.com/alethialabs-io/alethialabs/commit/109cec05691fdf65db58a580278c819bf1881e4a))
* **cli:** addon enable keeps what it was not told to change — the Advanced override, settings and mode ([#5545](https://github.com/alethialabs-io/alethialabs/issues/5545)) ([#5557](https://github.com/alethialabs-io/alethialabs/issues/5557)) ([6ce6e96](https://github.com/alethialabs-io/alethialabs/commit/6ce6e962af536c2f7c82af2b5540938c7a9ac51f))
* **cli:** alethia logout deletes the kubeconfig credential cache ([#5348](https://github.com/alethialabs-io/alethialabs/issues/5348)) ([36ad973](https://github.com/alethialabs-io/alethialabs/commit/36ad97385ce2cc9678ad4e3f077a7c524da37b09)), closes [#5323](https://github.com/alethialabs-io/alethialabs/issues/5323)
* **cli:** alethia plan exits non-zero when the plan has problems, plus --detailed-exitcode ([#5600](https://github.com/alethialabs-io/alethialabs/issues/5600)) ([#5604](https://github.com/alethialabs-io/alethialabs/issues/5604)) ([67e9e99](https://github.com/alethialabs-io/alethialabs/commit/67e9e996212af19abba522747d887692737cbc07))
* **cli:** plan and apply address environments by id; the env resolver ranks exact name over stage ([#5583](https://github.com/alethialabs-io/alethialabs/issues/5583)) ([#5589](https://github.com/alethialabs-io/alethialabs/issues/5589)) ([4018224](https://github.com/alethialabs-io/alethialabs/commit/4018224d17f09ca74887e19c4f6579985a6717b1))
* **cli:** plan shows and apply refuses a lifecycle change on an existing environment ([#5590](https://github.com/alethialabs-io/alethialabs/issues/5590)) ([#5599](https://github.com/alethialabs-io/alethialabs/issues/5599)) ([1cc01c9](https://github.com/alethialabs-io/alethialabs/commit/1cc01c9d8123e5852eb314a1a04263fe98bac9fa))
* **destroy:** refuse to destroy a Fabric owner while tenants are placed on it; --cascade destroys them first ([#5259](https://github.com/alethialabs-io/alethialabs/issues/5259)) ([6faafba](https://github.com/alethialabs-io/alethialabs/commit/6faafba835df44cf35ec72e860813bce2c623e4c))
* **kubeconfig:** bind a mint to the credential that asked; service tokens mint read-only only ([#5350](https://github.com/alethialabs-io/alethialabs/issues/5350)) ([ba743f0](https://github.com/alethialabs-io/alethialabs/commit/ba743f0464192b3073327b07e9f85795bd8b630e)), closes [#5310](https://github.com/alethialabs-io/alethialabs/issues/5310)

## [0.7.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.6.1...cli-v0.7.0) (2026-09-24)


### Features

* **auth:** the CLI device screen names what it hands over, and "This isn't me" now denies it ([#4035](https://github.com/alethialabs-io/alethialabs/issues/4035)) ([cc6489a](https://github.com/alethialabs-io/alethialabs/commit/cc6489aa31e07260a0e7e4e288740489ff0a026c))
* **brand:** every token projected, lossy or refused — gen:go-brand with a no-silent-gap guard ([#3697](https://github.com/alethialabs-io/alethialabs/issues/3697)) ([93668e1](https://github.com/alethialabs-io/alethialabs/commit/93668e1f02754dee6db2b139a27d5a79225836f5)), closes [#3668](https://github.com/alethialabs-io/alethialabs/issues/3668)
* **cli:** --org becomes a real global, and the provider routes obey it ([#4029](https://github.com/alethialabs-io/alethialabs/issues/4029)) ([778f8bc](https://github.com/alethialabs-io/alethialabs/commit/778f8bc04f7ffc3a66b483e31db5c042498dbcb9))
* **cli:** `alethia init` writes the file and `alethia up` runs the whole path ([#4322](https://github.com/alethialabs-io/alethialabs/issues/4322)) ([ab73135](https://github.com/alethialabs-io/alethialabs/commit/ab73135e2d1ddfea2a09a8a4c70c325fde542b71))
* **cli:** add cursor-paged inline table widget ([#4203](https://github.com/alethialabs-io/alethialabs/issues/4203)) ([6dc4de4](https://github.com/alethialabs-io/alethialabs/commit/6dc4de48ff9cfc5468644bafdb0b818415a88b56))
* **cli:** add install-aware self-update ([#3535](https://github.com/alethialabs-io/alethialabs/issues/3535)) ([fc86f99](https://github.com/alethialabs-io/alethialabs/commit/fc86f99abdab32db6844d97e9eac9605806b403e))
* **cli:** add shared field spec kit ([#4235](https://github.com/alethialabs-io/alethialabs/issues/4235)) ([73b4e7c](https://github.com/alethialabs-io/alethialabs/commit/73b4e7c01577f8330f770fd6c33b22fe0ceb5119))
* **cli:** alethia.yaml and `alethia apply` — the project as a file, no id or tuple leaves the terminal ([#4303](https://github.com/alethialabs-io/alethialabs/issues/4303)) ([e39703f](https://github.com/alethialabs-io/alethialabs/commit/e39703f623b8148a8539afdd1b84961236c1e1aa))
* **cli:** break-glass takes every field as a flag, and confirms what it is about to do ([#3832](https://github.com/alethialabs-io/alethialabs/issues/3832)) ([14b4511](https://github.com/alethialabs-io/alethialabs/commit/14b451129e23533692dbe9e74a0d8c54ce534bda))
* **cli:** check:cli-surface enforces its four counters at zero, and the empty allowlist is deleted ([#4835](https://github.com/alethialabs-io/alethialabs/issues/4835)) ([53c4068](https://github.com/alethialabs-io/alethialabs/commit/53c4068d3f0a61a6b30655ae4b1fe74042c27376)), closes [#3664](https://github.com/alethialabs-io/alethialabs/issues/3664)
* **cli:** connectors take every field as a flag, and no id is copied between commands ([#3737](https://github.com/alethialabs-io/alethialabs/issues/3737)) ([fe7ed4b](https://github.com/alethialabs-io/alethialabs/commit/fe7ed4bf7aeeb315f6ad073a69c19fa7ddfd8038))
* **cli:** deep links built over the console's own route tree, not a string literal ([#4308](https://github.com/alethialabs-io/alethialabs/issues/4308)) ([d318a5d](https://github.com/alethialabs-io/alethialabs/commit/d318a5d7598961fba1d00d16a54ef1b06c5dca49))
* **cli:** login asks --force's question when a session exists, and component kinds stops inheriting flags it never read ([#4820](https://github.com/alethialabs-io/alethialabs/issues/4820)) ([5e3e4f5](https://github.com/alethialabs-io/alethialabs/commit/5e3e4f52cae02cbc79c8231d35b6f31624cec4ef))
* **cli:** one field spec behind the auth group's flags, forms and docs ([#3745](https://github.com/alethialabs-io/alethialabs/issues/3745)) ([5eee3b3](https://github.com/alethialabs-io/alethialabs/commit/5eee3b3c200fef13bd3e0d5381f639a41c346f78))
* **cli:** project design apply confirms only when the plan would DELETE ([#3782](https://github.com/alethialabs-io/alethialabs/issues/3782)) ([ade88e4](https://github.com/alethialabs-io/alethialabs/commit/ade88e4c150baf28c2f9780ca6dcca5b9c18ee35)), closes [#3699](https://github.com/alethialabs-io/alethialabs/issues/3699)
* **cli:** project plan/apply take a runner NAME, and apply resolves its own latest PLAN ([#4569](https://github.com/alethialabs-io/alethialabs/issues/4569)) ([38c714e](https://github.com/alethialabs-io/alethialabs/commit/38c714ecc27384e19617a8c58ad6310040c135de))
* **cli:** runners take every field as a flag, and no id is copied between commands ([#3785](https://github.com/alethialabs-io/alethialabs/issues/3785)) ([6780316](https://github.com/alethialabs-io/alethialabs/commit/6780316e9591657eaa07ffa78e663198df83a6e7))
* **cli:** the addon and agent groups stop asking for a copied id ([#3786](https://github.com/alethialabs-io/alethialabs/issues/3786)) ([340bc12](https://github.com/alethialabs-io/alethialabs/commit/340bc12286d4a321f7afbe7d1cf10fda3131b208)), closes [#3710](https://github.com/alethialabs-io/alethialabs/issues/3710)
* **cli:** the BYO-IaC group asks, and stops handing ids and URLs between commands ([#3801](https://github.com/alethialabs-io/alethialabs/issues/3801)) ([1ceebfc](https://github.com/alethialabs-io/alethialabs/commit/1ceebfc45c1701295016bce94e8679b3a409e404))
* **cli:** the census [#3664](https://github.com/alethialabs-io/alethialabs/issues/3664) flips does not exist, so build it — reporting, with all four counters refusing a zero ([#4378](https://github.com/alethialabs-io/alethialabs/issues/4378)) ([d4074c2](https://github.com/alethialabs-io/alethialabs/commit/d4074c2f3acb7fa3718da9757c8ffdf40f86dc93))
* **cli:** the clusters group gets a form, one money rule, and a docs page that is checked ([#3738](https://github.com/alethialabs-io/alethialabs/issues/3738)) ([7122cd8](https://github.com/alethialabs-io/alethialabs/commit/7122cd86d4ba4bd070c73efe42b1418b830e40b6))
* **cli:** the governance group stops asking for a copied id, and its docs are checked ([#3814](https://github.com/alethialabs-io/alethialabs/issues/3814)) ([de5b9bd](https://github.com/alethialabs-io/alethialabs/commit/de5b9bd4b150c21e0d9d7bc0166407150ede28d6))
* **cli:** the jobs group stops asking for a copied id ([#3740](https://github.com/alethialabs-io/alethialabs/issues/3740)) ([56f0aac](https://github.com/alethialabs-io/alethialabs/commit/56f0aac702b4cecf73ad667f7a6bf325487f5ddd))
* **cli:** the last field of `grants add` is picked from its kind's live list, not typed ([#4572](https://github.com/alethialabs-io/alethialabs/issues/4572)) ([f6be142](https://github.com/alethialabs-io/alethialabs/commit/f6be142763524513c210125af63b5fa1444efe48))
* **cli:** the last four leaves that took input with no way to be asked ([#4539](https://github.com/alethialabs-io/alethialabs/issues/4539)) ([3d92ebf](https://github.com/alethialabs-io/alethialabs/commit/3d92ebf522598493d36d1b50dafcf41ada5477bc)), closes [#4454](https://github.com/alethialabs-io/alethialabs/issues/4454)
* **cli:** the org group takes a name where it took a copied id ([#3807](https://github.com/alethialabs-io/alethialabs/issues/3807)) ([faef3f6](https://github.com/alethialabs-io/alethialabs/commit/faef3f65e9f1348abd2181c43dd44b5293ef35ca))
* **cli:** the project group asks instead of demanding a hand-assembled tuple ([#3748](https://github.com/alethialabs-io/alethialabs/issues/3748)) ([679e0cf](https://github.com/alethialabs-io/alethialabs/commit/679e0cffcd0466227be55f6878b146eb08bb71db))
* **cli:** the verify group stops asking for a copied id ([#3784](https://github.com/alethialabs-io/alethialabs/issues/3784)) ([d6be75f](https://github.com/alethialabs-io/alethialabs/commit/d6be75f1ea50981548ae881dcf44f622b29da6af))


### Bug Fixes

* **cli:** [#3941](https://github.com/alethialabs-io/alethialabs/issues/3941)'s stream stub never reached the gate it was written for ([#4020](https://github.com/alethialabs-io/alethialabs/issues/4020)) ([98e1f6e](https://github.com/alethialabs-io/alethialabs/commit/98e1f6e11823cc6d3ec325436ae00ca9dbd1521d)), closes [#3912](https://github.com/alethialabs-io/alethialabs/issues/3912)
* **cli:** a script reading -o csv gets the wire value, not the cell a person reads ([#4193](https://github.com/alethialabs-io/alethialabs/issues/4193)) ([40dc42f](https://github.com/alethialabs-io/alethialabs/commit/40dc42f66db173eb61047e21df3e0e4122dff341)), closes [#4033](https://github.com/alethialabs-io/alethialabs/issues/4033)
* **cli:** alerts create posts the severity it matched, not the one you typed ([#4076](https://github.com/alethialabs-io/alethialabs/issues/4076)) ([8d55607](https://github.com/alethialabs-io/alethialabs/commit/8d556076278399f8e33aafcead1f8f5c625f45b6))
* **cli:** emit wire values for remaining csv rows ([#4205](https://github.com/alethialabs-io/alethialabs/issues/4205)) ([b2e1f20](https://github.com/alethialabs-io/alethialabs/commit/b2e1f20747d1a43386680928203e0773a6f09c57))
* **cli:** one absolute date, one rounding rule, one dash — the render sweep [#3659](https://github.com/alethialabs-io/alethialabs/issues/3659) named ([#4034](https://github.com/alethialabs-io/alethialabs/issues/4034)) ([e53d4f0](https://github.com/alethialabs-io/alethialabs/commit/e53d4f0cd85b570abe2b46fee1f9fed9902d7d6b))
* **cli:** render billing-group money and minutes through packages/core/format ([#3736](https://github.com/alethialabs-io/alethialabs/issues/3736)) ([9c725a7](https://github.com/alethialabs-io/alethialabs/commit/9c725a74c78982d13f8bc9f024da85d8a4227922))
* **cli:** send canonical enum values ([#3910](https://github.com/alethialabs-io/alethialabs/issues/3910)) ([f793fdd](https://github.com/alethialabs-io/alethialabs/commit/f793fdd5d104726bafc2a8ba94fa074ae2a037ca))
* **cli:** the grants comments stop saying the wire accepts any resource_type ([#4789](https://github.com/alethialabs-io/alethialabs/issues/4789)) ([931828b](https://github.com/alethialabs-io/alethialabs/commit/931828be36c073f4142dffe5d7872453bf253d0f))
* **cli:** the prompt gate and the spinner were writing to the wrong streams ([#3847](https://github.com/alethialabs-io/alethialabs/issues/3847)) ([69a52fc](https://github.com/alethialabs-io/alethialabs/commit/69a52fc1248fbb4307aa3c6ddc57a78317d41544))
* **cli:** the token refresh leaves the document alone, and the login confirm stops drawing where it cannot be seen ([#3912](https://github.com/alethialabs-io/alethialabs/issues/3912)) ([#3941](https://github.com/alethialabs-io/alethialabs/issues/3941)) ([c54a299](https://github.com/alethialabs-io/alethialabs/commit/c54a2999f5f96ee117b217d034e7d391a48c4e4d))
* **cli:** three destructive commands had no confirmation, and the test that would have caught them walked a hand-written list ([#3683](https://github.com/alethialabs-io/alethialabs/issues/3683)) ([6130c17](https://github.com/alethialabs-io/alethialabs/commit/6130c1714f3d1107ef78b10cca409706ebaabc61))

## [0.6.1](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.6.0...cli-v0.6.1) (2026-08-30)


### Bug Fixes

* **fabric:** a create-matrix with shared placements built a project that could never apply ([#3345](https://github.com/alethialabs-io/alethialabs/issues/3345)) ([203a655](https://github.com/alethialabs-io/alethialabs/commit/203a65519a1ec821d1cbc7e4fb11e9eadb8bb3cc))

## [0.6.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.5.0...cli-v0.6.0) (2026-08-29)


### Features

* **cli:** service-account tokens — `alethia` can finally run without a browser ([#2786](https://github.com/alethialabs-io/alethialabs/issues/2786)) ([c9740a3](https://github.com/alethialabs-io/alethialabs/commit/c9740a397b251aa50ea2e3c902604d99ddf65d04))


### Bug Fixes

* **cli:** remove --git-credential-id, and tell the user what actually authorizes a private clone ([#3211](https://github.com/alethialabs-io/alethialabs/issues/3211)) ([56d71fc](https://github.com/alethialabs-io/alethialabs/commit/56d71fc908b17028dbbe5ebaca8f7aaadebf9ea3)), closes [#2788](https://github.com/alethialabs-io/alethialabs/issues/2788)

## [0.5.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.4.0...cli-v0.5.0) (2026-08-11)


### Features

* **ci:** arm the Go coverage ratchet, and revive both badges that have been dead since July ([#2001](https://github.com/alethialabs-io/alethialabs/issues/2001)) ([fa093c2](https://github.com/alethialabs-io/alethialabs/commit/fa093c2436f685b9ffa6db387130ac459de248e9))
* **cli:** `alethia verify receipt` — the signed evidence receipt, from the terminal ([#2341](https://github.com/alethialabs-io/alethialabs/issues/2341)) ([8f4cb1b](https://github.com/alethialabs-io/alethialabs/commit/8f4cb1b36c99b470c5df0ad3d29807560c373928))
* **cli:** addon enable / disable — the marketplace becomes scriptable ([#2319](https://github.com/alethialabs-io/alethialabs/issues/2319)) ([ed13b9a](https://github.com/alethialabs-io/alethialabs/commit/ed13b9a9aaf72309b6123c2c26e923fd295626b1))
* **cli:** alethia connector hetzner — the one cloud you had to leave the terminal for ([#2316](https://github.com/alethialabs-io/alethialabs/issues/2316)) ([6f52901](https://github.com/alethialabs-io/alethialabs/commit/6f5290149fcc04b4c4a7bcf07e1a3d0663b846b2))
* **cli:** alethia runner register — and harden the last route on the raw CLI seam ([#2317](https://github.com/alethialabs-io/alethialabs/issues/2317)) ([1fbb6ad](https://github.com/alethialabs-io/alethialabs/commit/1fbb6ad97c08589343ebc79f71633c6626fc89a7))
* **cli:** attach, scan and detach your own charts and IaC from the terminal ([#2321](https://github.com/alethialabs-io/alethialabs/issues/2321)) ([f81fdb6](https://github.com/alethialabs-io/alethialabs/commit/f81fdb692de467ef38de31e5ea73d6b59d81e5d1))
* **cli:** author components per ENVIRONMENT — and stop a remove destroying the sibling tier ([#2309](https://github.com/alethialabs-io/alethialabs/issues/2309)) ([7f96ec3](https://github.com/alethialabs-io/alethialabs/commit/7f96ec320a2f0bdededafd964ccf699cce24ed05))
* **cli:** placement from the terminal — a two-tier project stops costing two clusters ([#2313](https://github.com/alethialabs-io/alethialabs/issues/2313)) ([b09c6ac](https://github.com/alethialabs-io/alethialabs/commit/b09c6ac1bc1f3a587a309cf223ef399d4419303d))


### Bug Fixes

* **alibaba:** withdraw the WAF offer — the WAF 3.0 instance is account-scoped and a project cannot own it ([#1841](https://github.com/alethialabs-io/alethialabs/issues/1841)) ([#1970](https://github.com/alethialabs-io/alethialabs/issues/1970)) ([675745e](https://github.com/alethialabs-io/alethialabs/commit/675745e91eac59811eadae45b878e273d5c492f5))
* **auth:** require explicit approval for the CLI device flow, and bound, expire and secure the credential path ([#2233](https://github.com/alethialabs-io/alethialabs/issues/2233)) ([d05a1c9](https://github.com/alethialabs-io/alethialabs/commit/d05a1c958faa29474ac51c6ae4cd91f70978914c))
* **cli:** honour --no-input in confirm() and add an explicit --yes to the destructive commands ([#2239](https://github.com/alethialabs-io/alethialabs/issues/2239)) ([f5ca7ed](https://github.com/alethialabs-io/alethialabs/commit/f5ca7ed6182b98c55edd56d9f1f03abd07b7276c))
* **cli:** measure the coverage gate off the profile, not `go tool cover -func` ([#2275](https://github.com/alethialabs-io/alethialabs/issues/2275)) ([7a7fd4d](https://github.com/alethialabs-io/alethialabs/commit/7a7fd4db04322163ef3603d41471aeb8dea6cd4c)), closes [#1990](https://github.com/alethialabs-io/alethialabs/issues/1990)
* **runners:** the deploy form offered clouds whose runner templates do not exist ([#1817](https://github.com/alethialabs-io/alethialabs/issues/1817)) ([b4dae57](https://github.com/alethialabs-io/alethialabs/commit/b4dae5761655838105b4b768674c1094397acf63)), closes [#1794](https://github.com/alethialabs-io/alethialabs/issues/1794)
* **ui:** align table headers, neutralise newlines in cells, and stop swallowing write errors ([#2224](https://github.com/alethialabs-io/alethialabs/issues/2224)) ([4a77a9d](https://github.com/alethialabs-io/alethialabs/commit/4a77a9d75a11f32c3b7322f0c85937de846867d9))

## [0.4.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.3.0...cli-v0.4.0) (2026-07-30)


### Features

* **runner:** scan BYO charts pulled from an OCI registry ([#1300](https://github.com/alethialabs-io/alethialabs/issues/1300)) ([#1313](https://github.com/alethialabs-io/alethialabs/issues/1313)) ([e18d171](https://github.com/alethialabs-io/alethialabs/commit/e18d171088f0792fc1bb4fc7a65713acc48eb6d4))


### Bug Fixes

* **fleet:** `fleet set` creates a pool when the provider has none (upsert) ([#871](https://github.com/alethialabs-io/alethialabs/issues/871)) ([8a5510c](https://github.com/alethialabs-io/alethialabs/commit/8a5510c57715669d79aee86cbc32746071c0ed19))

## [0.3.0](https://github.com/alethialabs-io/alethialabs/compare/cli-v0.2.1...cli-v0.3.0) (2026-07-19)


### Features

* **breakglass:** audited, gated, blast-radius-bounded privileged recovery backend + CLI ([#364](https://github.com/alethialabs-io/alethialabs/issues/364)) ([d001598](https://github.com/alethialabs-io/alethialabs/commit/d001598b293bdf75190d54ed719ee29b61fd6e8e))
* **cli:** addon/chart/iac project-source commands ([#828](https://github.com/alethialabs-io/alethialabs/issues/828)) ([62ea144](https://github.com/alethialabs-io/alethialabs/commit/62ea14453586cb4414ab7ca112c6942a34e4c36c))
* **cli:** broaden install channels (Scoop, deb/rpm/apk) + wire get.alethialabs.io ([#359](https://github.com/alethialabs-io/alethialabs/issues/359)) ([7c18ce9](https://github.com/alethialabs-io/alethialabs/commit/7c18ce907a1babfb785bd38a56190036dd537ddc))
* **cli:** cloud-inventory + org-settings + agent commands ([#830](https://github.com/alethialabs-io/alethialabs/issues/830)) ([d4901bb](https://github.com/alethialabs-io/alethialabs/commit/d4901bbf41a492e8eacb30ee9fafe247a6369fde))
* **cli:** drift + cost project posture commands ([#825](https://github.com/alethialabs-io/alethialabs/issues/825)) ([462de90](https://github.com/alethialabs-io/alethialabs/commit/462de9098fd595bbf5c943553adb76be9cd0ead5))
* **cli:** fix Homebrew release pipeline + surface richer data in CLI UI ([#351](https://github.com/alethialabs-io/alethialabs/issues/351)) ([9bcfc17](https://github.com/alethialabs-io/alethialabs/commit/9bcfc17f5080016f79928e9d55b56fcd8669a6ac))
* **cli:** make ArgoCD legible on the CLI — cluster get/list + GitOps sync/health ([#785](https://github.com/alethialabs-io/alethialabs/issues/785)) ([d22e6d9](https://github.com/alethialabs-io/alethialabs/commit/d22e6d971106c90cd32eef08f4d5ee753a2c1af6))
* **cli:** promotion + staged delivery-pipeline commands ([#829](https://github.com/alethialabs-io/alethialabs/issues/829)) ([df4879f](https://github.com/alethialabs-io/alethialabs/commit/df4879f5b0582fcb2a4dec5796431ce57b93a418))
* **cli:** protection + probes environment-state commands ([#826](https://github.com/alethialabs-io/alethialabs/issues/826)) ([b2fc041](https://github.com/alethialabs-io/alethialabs/commit/b2fc0410dffeee546c2862e7cf173c29b4305053))
* **cli:** repo/provider/config-export commands + verify wire fix ([#822](https://github.com/alethialabs-io/alethialabs/issues/822)) ([dbcc7e8](https://github.com/alethialabs-io/alethialabs/commit/dbcc7e899c1e81a20f8f01d5e4fe4688126eccf2))
* **connectors:** Alibaba cloud-shell setup script + UI tab + CLI flow ([#448](https://github.com/alethialabs-io/alethialabs/issues/448)) ([9e12fee](https://github.com/alethialabs-io/alethialabs/commit/9e12fee72acdc56191b5002d3e0cf73027f240c5))
* **connectors:** AWS cloud-shell setup script + UI tab + CLI flow ([#451](https://github.com/alethialabs-io/alethialabs/issues/451)) ([76ee574](https://github.com/alethialabs-io/alethialabs/commit/76ee5746d1a1b556e7c5ce941a3b21d775183ae5))
* **db:** add PROBE_CLUSTER job kind + environment_probes history table (BYOC B2.1) ([#449](https://github.com/alethialabs-io/alethialabs/issues/449)) ([c7e6732](https://github.com/alethialabs-io/alethialabs/commit/c7e6732957b8e4fa7d7c7fcf3829523e65095023))
* **fabric:** W-g1 CLI --env — target a specific environment on plan/apply/destroy ([#843](https://github.com/alethialabs-io/alethialabs/issues/843)) ([#863](https://github.com/alethialabs-io/alethialabs/issues/863)) ([6b745ab](https://github.com/alethialabs-io/alethialabs/commit/6b745ab2740e541124cdb3ad674c624d5ae033cd))
* **observability:** OpenTelemetry traces + metrics on the traceparent substrate ([#346](https://github.com/alethialabs-io/alethialabs/issues/346)) ([cf8caf8](https://github.com/alethialabs-io/alethialabs/commit/cf8caf8595900dfb10657a6756849d5c077b7708))
* **services:** W2 [#0](https://github.com/alethialabs-io/alethialabs/issues/0) seam — resolved_image output field + BUILD job kind + result contract ([#597](https://github.com/alethialabs-io/alethialabs/issues/597)) ([73650f4](https://github.com/alethialabs-io/alethialabs/commit/73650f4116e7857ac23c2d1ece400fbda0ef653a))


### Bug Fixes

* **ci:** make Go modules tidy standalone + fix the CLI mirror sync ([#851](https://github.com/alethialabs-io/alethialabs/issues/851)) ([65c7406](https://github.com/alethialabs-io/alethialabs/commit/65c74067762c2c26002181c8d6c7dc973d5e4470))
* **connectors:** deliver Azure platform app id to browser + CLI at runtime ([#423](https://github.com/alethialabs-io/alethialabs/issues/423)) ([93b0f74](https://github.com/alethialabs-io/alethialabs/commit/93b0f74301d856c1a09b05bd254dbbe40cde9820))
