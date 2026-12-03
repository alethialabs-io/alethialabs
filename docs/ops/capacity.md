<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Console capacity: load sanity check

This page records the load sanity check of sign-in and the dashboard that board unit REL-L9 (#6910)
asks for: a scripted run against a sandbox env, with requests per second and memory at the knee. It
is a sanity check before the beta, not a benchmark. It answers one question: is the console nowhere
near a limit that launch-day traffic could reach on the production box?

## How to run it

The instrument is [`scripts/ops/load-sanity/load-sanity.mjs`](../../scripts/ops/load-sanity/load-sanity.mjs).
It runs on the sandbox box, beside the console it measures, so the numbers are the server's and not
the tunnel's. [`prod-server.sh`](../../scripts/ops/load-sanity/prod-server.sh) builds and serves the
production server from the same env tree.

```bash
pnpm env:up                                   # a branch env, seeded with the demo org
pnpm env:ssh                                  # then, in the env's tree on the box:

# 1. the env's own development server
node scripts/ops/load-sanity/load-sanity.mjs \
  --base http://localhost:3100 --origin https://env1-dev.alethialabs.io \
  --log /var/log/alethia-<slug>.log --email dana@acme.example \
  --steps 1,2,4,8,16,32 --step-seconds 15 --accept-terms --out /root/load-dev.json

# 2. the production build, served beside it (signs in through the development server)
bash scripts/ops/load-sanity/prod-server.sh build && bash scripts/ops/load-sanity/prod-server.sh start 3900
node scripts/ops/load-sanity/load-sanity.mjs \
  --base http://localhost:3900 --signin-base http://localhost:3100 --cf-ip \
  --origin https://env1-dev.alethialabs.io --log /var/log/alethia-<slug>.log \
  --email dana@acme.example --steps 1,2,4,8,16,32,64 --step-seconds 20 --out /root/load-prod.json
bash scripts/ops/load-sanity/prod-server.sh stop

pnpm env:down && pnpm env:reap --now          # from the main checkout
```

Do not run `pnpm env:up` between the build and the measurement. When the source tree has changed,
`env:up` deletes `apps/console/.next`, and the standalone build is inside it.

The script measures two scenarios:

- **`login`**: an anonymous `GET /login`, which is the sign-in page.
- **`dashboard`**: a signed-in `GET /<org>`, which is the organization home that `/` redirects to.
  The session is the demo owner's, made through the real email-OTP flow, so the page renders the
  seeded demo organization.

For each scenario, the script runs a closed loop at each concurrency for a fixed time. Every 500 ms
it samples the resident memory (RSS) of the process tree that listens on the console port, and the
box's `MemAvailable`. Any answer that is not a 200 is an error. This includes a redirect, because a
redirect means that the session or the terms gate bounced the request. The **knee** is the last step
that still scaled: at least 10% more requests per second than the step before it, no errors, and a
p95 below 5 s. The script also times a few complete OTP sign-ins, one at a time, because the code
endpoint is rate limited.

## Result: 2026-12-03

The box was a Hetzner cpx42 (8 vCPU AMD EPYC Genoa, 15.6 GB), with Node v22.23.1. The branch env
was seeded with the demo data. The raw results are
[`2026-12-03-production-build.json`](../../scripts/ops/load-sanity/results/2026-12-03-production-build.json)
and
[`2026-12-03-development-server.json`](../../scripts/ops/load-sanity/results/2026-12-03-development-server.json).

### Production build: the number that matters

This is `next build` (`output: standalone`) served by `node apps/console/server.js`, which is what
the console image runs. It used 20 s per step. The idle RSS was 538 MB.

| Scenario | Concurrency | Requests | Req/s | p50 ms | p95 ms | p99 ms | Errors | Console RSS peak MB |
|---|---|---|---|---|---|---|---|---|
| login | 1 | 1811 | 90.5 | 11 | 16 | 21 | 0% | 895 |
| login | 2 | 2647 | 132.3 | 15 | 22 | 27 | 0% | 902 |
| login | 4 | 2837 | 141.7 | 27 | 40 | 45 | 0% | 896 |
| login | 8 | 3168 | 158.1 | 48 | 72 | 84 | 0% | 890 |
| login | 16 | 3648 | 182.1 | 86 | 116 | 135 | 0% | 893 |
| login | 32 | 4224 | 210.1 | 149 | 183 | 206 | 0% | 897 |
| login | 64 | 3891 | 193.3 | 320 | 418 | 454 | 0% | 905 |
| dashboard | 1 | 266 | 13.3 | 72 | 105 | 128 | 0% | 1254 |
| dashboard | 2 | 322 | 16.0 | 122 | 151 | 174 | 0% | 1793 |
| dashboard | 4 | 364 | 18.1 | 218 | 259 | 272 | 0% | 1795 |
| dashboard | 8 | 336 | 16.6 | 466 | 637 | 703 | 0% | 2201 |
| dashboard | 16 | 336 | 16.4 | 980 | 1079 | 1102 | 0% | 2202 |
| dashboard | 32 | 352 | 16.7 | 1908 | 2281 | 2356 | 0% | 2605 |
| dashboard | 64 | 341 | 15.7 | 4059 | 4587 | 4675 | 0% | 2676 |

**At the knee:**

- **Dashboard: 18.1 req/s at concurrency 4, p95 259 ms, console RSS 1795 MB.** Past the knee the
  throughput stays at about 16 to 18 req/s, and the latency grows in proportion to the concurrency:
  the requests queue. At 64 concurrent requests the p95 was 4.6 s and the RSS was 2676 MB. No
  request failed.
- **Sign-in page: 132.3 req/s at concurrency 2, p95 22 ms, console RSS 902 MB.** That is the knee by
  the 10% rule. Throughput kept rising more slowly, to a peak of 210 req/s at concurrency 32, with a
  p95 of 183 ms. The RSS stayed flat at about 900 MB.
- **A complete email-OTP sign-in** took 98 ms and 91 ms. These were timed through the development
  server, because a production build sends the code by email.

### Development server: for comparison only

This is the env's own console, `next dev` with Turbopack, which is what every branch env serves. It
used 15 s per step. It renders each dashboard about 7 times slower than the production build (1.9
against 13.3 req/s at concurrency 1), and its RSS of 3.5 to 5.4 GB includes the compiler. **Do not
read capacity from these numbers.** They are recorded so that nobody repeats the run against a
branch env and takes it as the production answer.

| Scenario | Concurrency | Req/s | p95 ms | Errors | Console RSS peak MB |
|---|---|---|---|---|---|
| login | 1 | 13.6 | 90 | 0% | 5445 |
| login | 2 | 16.4 | 141 | 0% | 4097 |
| login | 8 | 16.1 | 541 | 0% | 4436 |
| login | 16 | 5.5 | 755 | 93.2% | 4453 |
| dashboard | 1 | 1.9 | 561 | 0% | 3621 |
| dashboard | 8 | 1.7 | 5313 | 0% | 3748 |
| dashboard | 16 | 0.6 | 10 | 97.8% | 3799 |

At concurrency 16 the development server failed most requests at the connection level, with no HTTP
status. That run did not record the cause. The script now records the cause of each failed request
(for example `ERR:ECONNRESET`) in the result. A separate probe of 16 concurrent requests just after
the run returned 160 of 160 with status 200, so the failure was not reproduced.

## What this means for the beta

- **Memory is not the first limit.** The production server used 0.5 GB idle and peaked at 2.7 GB
  under 64 concurrent dashboard requests. Even at that peak, it would fit on the CAX31 (16 GB) that
  the beta specification requires, with room for Postgres, OpenFGA, SeaweedFS and the bundled runner.
- **Dashboard throughput is the first limit:** about 16 to 18 renders per second for one console
  process. Past that point requests queue, and they do not fail. At an assumed rate of one dashboard
  load every 10 s per active user, that is roughly 160 users who are actively clicking at the same
  time before the p95 passes 1 s. That figure is an estimate derived from the measurement. It was
  not measured.
- **The run does not show where the dashboard time goes.** It did not measure CPU for each process,
  or time in Postgres. Throughput that stays flat while latency grows matches a single saturated
  queue, such as the console's one Node event loop. This is an inference, and the run did not test
  it. A second console replica, or a cheaper dashboard query, is the lever to evaluate if the beta
  approaches this limit.

## The limits of this check

- **Box.** The run was on the sandbox's cpx42, an x86 machine with 8 vCPU. Production is an ARM CAX
  box. A Node event loop uses one core, so the dashboard figure depends on single-core speed more
  than on the core count. The run did not measure single-core speed on the CAX.
- **Build.** `@alethia/ee` was the env's development build, not the release image's build. The
  server ran without a container, so no cgroup limit applied.
- **Storage keys.** A production boot refuses the template storage keys of a branch env, so
  `prod-server.sh` gave the server throwaway keys. Neither scenario reads or writes object storage.
  If one did, the request would fail and the script would count it as an error.
- **Client IP.** Production auth needs the `cf-connecting-ip` header that Cloudflare sets. `--cf-ip`
  sent one from the 198.18.0.0/15 benchmark range, with one address for each worker.
- **Network.** The load came from loopback on the same box, so the tunnel, Cloudflare and Caddy were
  not measured. The load generator shared the box's CPUs with the console.
- **Data.** There was one signed-in user and one seeded demo organization. A tenant with much more
  data, or many distinct sessions, could render the dashboard more slowly.
