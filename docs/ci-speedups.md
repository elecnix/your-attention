# CI speed-ups

This report measures how long the `ci` workflow takes and ranks the changes that would shorten it. It doesn't change code. Every saving below is an estimate from the measurements, and the pull request that does an item must measure the real number.

## Baseline

The sample is the ten most recent successful `ci` runs on `main` and the ten most recent on pull requests, 18 distinct runs after the overlap, taken on 2026-12-11. The Windows unit tier was one job until [#555](https://github.com/elecnix/your-attention/pull/555) split it into three shards, so only two runs in the sample show the sharded layout.

| Layout | Runs | Run wall time | Job that finished last |
| -- | -- | -- | -- |
| One Windows unit job, before #555 | 16 | median 17.3 minutes, range 12.0 to 19.5 | `test (unit, windows-latest)` in 15 runs, `test (unit, macos-latest)` in one |
| Windows split in shards, after #555 | 2 | 8.3 and 8.8 minutes | `browser` in both |

The complaint of 20 to 30 minutes per check matches the first row plus queue time. The second row is the state of `main` now. The sample is small, so read 8.5 minutes as the current figure and not as a settled median.

The other workflows are not a factor. For pull requests, `dupdelta` takes a median of 1.3 minutes, `prose` 0.6, `pr-body` 0.4 and `review started` 0.1.

### Time per job

Wall time of successful jobs, in minutes. The pre-split Windows row comes from 16 runs, the Windows shard rows from the two runs after #555, and the other rows from 18. Every figure in this table is the whole job, setup included, and so are the Windows seconds quoted in the sections below. Exactly one Windows shard per run is slow, and it was a different shard in each run. The quick-shard row is the slower of the two quick shards in the slower run.

| Job | Median | Worst |
| -- | -- | -- |
| `test (unit, windows-latest)` before the split | 17.2 | 19.4 |
| `test (unit, windows-latest)` slow shard, run 48841266697 | 7.7 | 7.7 |
| `test (unit, windows-latest)` slow shard, run 48843570260 | 7.0 | 7.0 |
| `test (unit, windows-latest)` the two quick shards, both runs | 2.1 | 2.1 |
| `browser` | 8.9 | 10.5 |
| `test (unit, macos-latest)` | 6.9 | 8.4 |
| `test (unit, ubuntu-latest)` | 3.5 | 4.2 |
| `test (integration, windows-latest)` | 3.1 | 3.5 |
| `test (integration, macos-latest)` | 2.9 | 3.2 |
| `test (integration, ubuntu-latest)` | 2.5 | 2.9 |
| `cloudflare` | 0.7 | 0.9 |
| `typecheck` (both checkers) | 0.4 | 0.6 |

### Step times

The tests run for most of the job. Setup is small.

| Step | Median |
| -- | -- |
| `browser`, Playwright run of 572 tests on 2 workers | 504 seconds at the median, which is 8.4 minutes. One run's log shows 7.2 minutes |
| unit tests, all runners | 368 seconds |
| integration tests, all runners | 126 seconds |
| `npm ci` | 12 to 35 seconds, the slowest on Windows |
| `browser`, browser and system libraries from the cache | 15 seconds to restore, 8 to install |
| `browser`, `storybook build` | under 3 seconds |
| age install | cached already, under 8 seconds |

Caching has little left to give. The npm cache, the Playwright cache and the age cache already work.

### The Windows shards are unbalanced

`scripts/unit-shards.ts` splits files by size, on the idea that size predicts duration. It does not. In the two sharded runs, the heaviest shard took 461 and 419 seconds and the lightest 58 and 85 seconds. The heavy shard changes index between runs, and the results below show that a new file shifting the greedy assignment does not explain it: the slow shard moves even when the split is identical.

I timed each of the 195 unit files alone on Ubuntu, two at a time. The tier sums to 106 seconds there. Placing the files by size gives shards of 28, 52 and 26 seconds. Placing the same files by measured time gives 36, 35 and 35. A size-balanced split leaves the heaviest shard 48 percent over the ideal. The Windows runner is slower and spawns processes at a higher cost, so the real skew is worse, as the CI times show.

The slowest files locally are `triage-example` (11 s), `otp` (9), `secret-delivery` (7), `secret-access` (7), `secret-records` (6), `client-stream` (6), `secret` (5) and `node-test-runner` (5). Several start subprocesses or an age binary, and a file's size says little about that cost.

## Method

- 20 Actions API calls for run lists and job tables, 1 for the workflow list of pull requests, and 8 for job logs, 29 in all. Four of those log calls failed on terminal escape sequences before I added `--allow-escape-sequences`, so they counted against the quota.
- `$TMPDIR/ci-speedups` holds the responses, so a rerun is free.
- The per-file times come from a local run of each unit file with the repository's own runner. Load stayed under 4. They rank files and are not CI times.

## Ranked recommendations

Savings are minutes off the critical path of one run unless the item says otherwise. This is a public repository, so GitHub-hosted minutes are free and a shard adds nothing to the bill. A shard does repeat the setup of 40 to 60 seconds.

1. **Shard the browser tier three ways.** Saves about 4.9 minutes of job time, which shortens a run only once the Windows shard no longer finishes last. Playwright has `--shard=n/3` built in, and 572 tests on two workers take 8.4 minutes at the median. Each shard would take about 2.8 minutes of tests plus 55 seconds of setup, so the job drops from 8.9 to about 4. A `browser` gate job, shaped like `test-unit-windows-gate`, keeps the required check name. Risk: low. Each spec opens its own inbox, so specs don't share state. `teardown.ts` and `check:secrets` run once per shard, because each shard is a full job. Every spec still runs once, as Playwright guarantees for a shard set, so the proof is the same.
2. **Balance the Windows shards by measured time (tried, and it did not work).** Predicted a saving of about 3 minutes on the heaviest shard, and the measured run saved none. Keep a checked-in table of seconds per unit file and fall back to file size for a file the table lacks. A test fails when the table misses a file, and a script regenerates it. Risk: low, because the split is still deterministic and runs each file once. This item alone does not shorten the run, because `browser` finishes last, so its value shows after item 1. It also reduces the odds that `main` hits the 20-minute cap again.
3. **Split the macOS unit tier in two shards behind a gate job.** Saves about 2.5 minutes of job time, from the 6.9-minute median to about 4.4. The ruleset requires `test (unit, macos-latest)`, so a gate keeps that name, as #555 did for Windows. Risk: the macOS runner pool queued two jobs for 81 and 196 seconds in one run, and a second macOS job adds a second chance to wait. What the tests prove does not change.
4. **Add `cancel-in-progress` to `dupdelta.yml`.** Doesn't shorten the wait for the author, and frees a runner when a push replaces a run. The other pull request workflows have it already. Risk: none.
5. **Cache `node_modules` on the sharded and macOS jobs.** Saves 10 to 25 seconds a job, so at most half a minute on the critical path. The `npm ci` step takes 35 seconds on Windows. Restoring `node_modules` on Windows can be slower than it is worth, because small files restore slowly there. Risk: a stale tree if the key misses a native build input. I rank it low and would not do it before measuring items 1 to 3.
6. **Split the integration tier.** Saves nothing now. It takes 2.5 to 3.1 minutes and never finishes last, so I would leave it.

### Not recommended

- **Path filters on the browser tier or the workflow tests.** The workflow comment says why the whole workflow has no path filter: every job is a required check. A job-level `if` could skip a job and still report a pass, but the tests read `PRINCIPLES.md`, `SPEC.md` and `CLAUDE.md`, and the browser specs start the real server from `src/`, so almost any change can alter their result. A filter would move proof to a run that happens less often, which the speed-up rules forbid. The gain would only show on pull requests where no file the tests read has changed.
- **Longer timeouts, `--retries` or skipped tests.** They don't make anything faster.

### Outside the workflow files

A catch-up with `main` restarts every check. If the ruleset requires a branch to be up to date, a merge queue would run the checks once per queued change and remove the manual catch-up. That is a repository setting for the owner. I did not look at the ruleset, so I do not know whether it applies here.

## Results of the first runs

Measured on 2026-12-11, on the pull requests of these changes.

| Change | Run | Result |
| -- | -- | -- |
| Browser in three shards | 48848985323 | Shards took 3m42, 3m58 and 3m00, with a 4 second gate. The job took 8.9 minutes at the median before, so it saves about 4.9 minutes. |
| macOS unit in two shards | 48848991348 | Shards took 1m35 and 4m18, with a 9 second gate, against 6.9 minutes. The split is by file size and uneven, so the job falls by about 2.4 minutes, from 6.9 to 4m27 with the slow shard and the gate. |
| `cancel-in-progress` on dupdelta | none | A cancelled run shows on the next push. |

The whole run did not get shorter. It took 8.2 and 9.0 minutes in those two runs, because the Windows unit shards finish last. One of the three Windows shards takes 5 to 8 minutes and the other two take about 1.5 minutes, and the slow one changes from run to run (461, 419, 403 and 466 seconds in runs 48841266697, 48843570260, 48849228639 and 48855049070). A rerun of the slow shard on the same files took 424 seconds again, and every file in it runs about ten times slower than in a quick shard.

Weights do not predict it. A table of seconds per file from Linux did not help, and neither did one from Windows (run 48855049070: 466, 91 and 85 seconds). The seconds of a file depend on the shard around it. The pull request with those weights is open and held, as the record.

The cause is not Windows Defender. A sampler on the three shards of run 48859151477, kept as the `windows-samples-n` artifacts, shows the slow shard at about 28 percent of the processor in total, a disk that is idle, `node` using 0.3 to 1.2 processor seconds in each three second sample, and `MsMpEng` using 0.03 processor seconds in four minutes. The slow shard waits, and no test is to blame. A probe beside the tests (run 48862997065 and the group run of the closed #567) read a localhost lookup of 0.7 milliseconds, a connection of 1.2 milliseconds, small files in 21 milliseconds and a started `node` in 51 milliseconds on the slow shard, the same as on the quick ones. The files of that shard, cut into eight groups of about nine and run as eight processes, took 1 to 11 seconds each and delayed the event loop by at most 118 milliseconds. In the same run the slow shard was another one, so the slowness moves between runs with an identical split.

The finding is a long-lived Windows test process of about 65 files, whose slowness moves between runs and never appears in short processes. Its cause is unknown. The pull request that runs the Windows tier as twelve groups of about sixteen files tests that finding, and it reports its own numbers.

Until the Windows split changes, a run takes about 8 to 9 minutes, as the two measured runs did, because the slow Windows shard takes 6.7 to 7.8 minutes and the other jobs add their setup around it.

## Estimate before the runs

With items 1 to 3, the slowest job would be about 4.5 minutes, set by the Windows shards. The macOS shards take 4.3, the `browser` shards 4 and Ubuntu unit 3.5. Run wall time falls from about 8.5 minutes to about 5, a saving of about 3.5 minutes on top of the 10 or so minutes that #555 already took off. Cutting the unit tier below that needs a smaller slow file, such as `triage-example`, and a profile of what it waits for.
