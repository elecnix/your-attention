# Cloudflare CI trial

A scratch trial that runs this repository's checks on Cloudflare CI (`@cloudflare/ci` 0.2.0). A push to an Artifacts repository starts a Workflow. It installs once with a cache, then runs the typecheck and the unit tier in parallel, each in a new `standard-4` container. It has no deploy step, and the GitHub workflows don't change.

## Measurements

Run figures come from `wrangler workflows instances describe`, and each push time is the one that the pushing shell printed just before it sent the commit to the Artifacts repository. Both kinds appear below as rounded values.

| Measure | Cold cache | Warm cache | Warm cache, all green |
| -- | -- | -- | -- |
| Run | `06b8181a` | `578a3abc` | `4b8c3ce3` |
| Push to verdict | 333 s | 365 s | 335 s |
| Install step | 44 s (`npm ci` 22 s) | 3 s (cache hit) | 10 s (cache hit) |
| Typecheck step | 76 s | 76 s | 70 s |
| Typecheck command | 48 s | 50 s | 43 s |
| Unit step | 286 s | 359 s | 324 s |
| Unit tier alone | 236 s | 307 s | 252 s |
| Unit tests, passed and failed | 2843 and 1 | 2843 and 1 | 2844 and 0 |

On the cold run, the first runner's command started 12.6 s after its step and 16 s after the push. A separate run with the cache off, `2a866ec6`, split the start of a runner into 2.3 s to boot and 2.5 s to check out the source. It then ran a 20 s `npm ci` and a 3.5 s typecheck.

The typecheck command takes 43 to 50 s in the pipeline against 3.5 s in that separate run, which called `npm` directly. The pipeline calls it through `ci-run.sh`, which first gives the workspace to another user and makes a stand-in commit. That preparation is the likely cost, but the trial didn't time it on its own.

For the same base commit, GitHub Actions run `49137342786` took 12 to 14 s for `npm ci`, 247 s for the unit tier and 3 s for both type checkers. On a 16-core developer machine the unit tier took 373 s and 513 s in two runs, and the typecheck 9 s.

## Failures and their fixes

- The sandbox image's first process doesn't reap orphans. A killed grandchild stays as a zombie, and `test/unit/triage.test.ts` then reports it as alive. `ci-run.sh` runs each command under `tini -s`.
- The output of a passing unit tier, about 760 KB before encoding, exceeded the 1 MiB that a Workflow step returns. The unit runner now returns only the failures and the totals.
- The SDK keeps the last 20,000 characters of a failed runner's output, so an early test failure loses its name.
- The image needs `python3`, a Git commit and a non-root user for the unit tier.
- The SDK stores a snapshot of each successful runner in R2, with or without a cache, and needs R2 S3 keys for that.
- An image rollout is gradual. A push right after a deploy can run on the old image.
- A push that doesn't move a ref starts nothing.

## Limits, from the documentation

- Price of a `standard-4` runner (4 vCPU, 12 GiB, 20 GB) on the [containers pricing page](https://developers.cloudflare.com/containers/platform/pricing/): about 0.0067 USD a minute with all four vCPUs busy, and 0.0019 USD with idle vCPUs, past the included amounts of the 5 USD monthly plan.
- Docker inside a runner: the containers documentation says it works with `docker:dind`, and the sandbox guide requires `--iptables=false` and `--network=host`. The trial didn't test it.
- Status: the [Artifacts changelog](https://developers.cloudflare.com/artifacts/platform/changelog/) says generally available since 2026-12-10, while `wrangler` 4.153.0 still prints "open beta". No statement of general availability turned up for `@cloudflare/ci` 0.2.0.

## Run it again

Run these in `cloudflare-ci/`, with `wrangler` signed in and `CLOUDFLARE_ACCOUNT_ID` set.

```sh
npm ci
npx wrangler r2 bucket create your-attention-trial-ci-backups
npx wrangler artifacts repos create your-attention-trial --namespace ya-ci-trial
npm run deploy
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler containers list          # wait until the new image has rolled out
git push <artifacts remote> HEAD:refs/heads/trial-ci
npx wrangler workflows instances list your-attention-trial-ci
npx wrangler workflows instances describe your-attention-trial-ci <id> --json
```

For a warm run, delete the branch and push the same commit to it again, since the cache belongs to the ref.

## Delete it

An agent deleted this run's resources on 2026-12-13 and left the empty Artifacts namespace `ya-ci-trial` in place. The steps below remove a new deployment.

The R2 bucket must be empty before its deletion, so empty it in the dashboard first. The R2 API token behind the two secrets expires seven days after 2026-12-13.

```sh
npx wrangler delete --name your-attention-trial-ci
npx wrangler workflows delete your-attention-trial-ci
npx wrangler workflows delete your-attention-trial-measure
npx wrangler containers delete <container-id>   # the id that `npx wrangler containers list` prints
npx wrangler containers images list   # then: containers images delete <image>
npx wrangler r2 bucket delete your-attention-trial-ci-backups
npx wrangler artifacts repos delete your-attention-trial --namespace ya-ci-trial
```
