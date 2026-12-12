# Run the browser tests on a Linux machine

`npm run test:browser` drives the page in Playwright. The suite holds 325 tests across 49 files, which Playwright spreads over parallel workers: about three minutes on a 16-core machine. CI runs the same command in three shards, with `--shard=n/3`, in the `browser shard` jobs of `.github/workflows/ci.yml`, and a `browser` job reports whether every shard passed.

The suite supplies the credentials it needs. Each spec file starts its own inbox in a temporary home folder, and the OTP spec enrolls the RFC 6238 test key there, so nothing has to be running before you begin, and `OTP_KEY_SECRET` or a Cloudflare token never come into play.

## Install it on a Linux machine

Node 22.18 or later, which `engines` in `package.json` requires, and these four commands:

```sh
npm ci
npx playwright install --with-deps chromium
npm run storybook:build
npm run test:browser
```

`npm run storybook:build` comes first because the story specs serve `storybook-static`, and the build prints its output folder at the end.

## Why `--with-deps`

`npx playwright install chromium` downloads the browser and stops there. The headless shell still needs system libraries, and without them it does not start:

```text
error while loading shared libraries: libnspr4.so: cannot open shared object file: No such file or directory
```

A machine that ran the plain `install` hits this on the first spec. Playwright reports `Error: browserType.launch: Target page, context or browser has been closed`, and the loader's line sits under it, so the failure reads as a dead browser until you look at the stderr. `--with-deps` adds the step that installs the libraries, through the distribution's package manager.

## The sudo requirement

`install-deps` calls `apt-get install`, so it needs root. With `sudo` it runs unattended, which makes `sudo -n true` the check to run first.

Run it as a user without root and the output is `su: Authentication failure`, then `Failed to install browser dependencies`, then `Installation process exited with code: 1`.

That message names neither the library nor the missing privilege, so it reads as a broken install rather than a refused one.

On a machine that has sudo, `npx playwright install --with-deps chromium` is idempotent. The same command answers `0 newly installed` once the libraries are there, and lists each package it found: `libnspr4`, `libnss3`, `libatk1.0-0t64`, `libatk-bridge2.0-0t64`, `libxdamage1`, `libasound2t64` and `libatspi2.0-0t64`.

A machine without sudo fails at that step. Hawthorne is such a machine: its `chromium_headless_shell-1248` misses eight libraries, and `sudo -n true` answers `sudo: interactive authentication is required`. Its loader reports the first missing one:

```text
libnspr4.so => not found
libnss3.so => not found
libnssutil3.so => not found
libatk-1.0.so.0 => not found
libatk-bridge-2.0.so.0 => not found
libXdamage.so.1 => not found
libasound.so.2 => not found
libatspi.so.0 => not found
```

## Without root, unpack the packages yourself

`apt-get download` and `dpkg-deb -x` run as your own user, so a machine without sudo can still get the libraries. Download the packages into a folder of your own, unpack them beside it, and point the loader at what they wrote:

```sh
mkdir -p ~/.cache/pw-libs/debs && cd ~/.cache/pw-libs/debs
apt-get download libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libxdamage1 \
  libasound2t64 libatspi2.0-0t64 libcups2t64 libxres1
for d in *.deb; do dpkg-deb -x "$d" ../root; done
export LD_LIBRARY_PATH="$HOME/.cache/pw-libs/root/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
```

`libxres1` and `libcups2t64` answer what the full browser misses past the eight above. With `LD_LIBRARY_PATH` set, `npx playwright test` starts Chromium on hawthorne, and the suite runs as it does anywhere else. That export belongs to the shell that runs the tests, so a new shell needs it again.

Where `sudo -n true` succeeds, `--with-deps` installs them instead. A browser stopped in the loader is not a test failure worth reading.

## In a container, when no machine has sudo

The build of this repository stays on the host, with plain npm scripts. It defines neither a nix flake nor a Dockerfile or devcontainer, so the container below comes from Playwright itself. That image contains Chromium and every library it needs, which makes it the path for a machine without sudo. Its tag follows the `@playwright/test` version in `package.json`, and the browser inside is the revision that version pins.

```sh
docker run --rm -v "$PWD":/work -w /work mcr.microsoft.com/playwright:v1.64.1-noble \
  sh -c 'npm ci && npm run storybook:build && npm run test:browser'
```

The image runs as root. Add `--user "$(id -u):$(id -g)"` to keep `node_modules` and `test-results` owned by you, and expect `install-deps` to refuse there as the section above describes. It has nothing to install in that image.

## Check the install with one file

Before a full run, the 24 tests of `answering.spec.ts` show whether the browser starts at all:

```sh
npx playwright test test/browser/answering.spec.ts
```
