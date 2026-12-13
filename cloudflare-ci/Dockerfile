# The sandbox server image of @cloudflare/sandbox 0.12.1, which already ships Node 22, npm, git, ca-certificates and the
# squashfs tools the cache snapshots need.
FROM docker.io/cloudflare/sandbox:0.12.1@sha256:ea9b35e61c800eddbc4450fad333e5dd26033a06f7d36624388b0711bef9f8c5

# age 1.4 and age-plugin-batchpass, as .github/actions/setup-age installs them, so the secret age suites run.
RUN set -eu; \
    curl -fsSL -o /tmp/age.tgz https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz; \
    echo "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd  /tmp/age.tgz" | sha256sum -c -; \
    tar -xzf /tmp/age.tgz -C /usr/local/bin --strip-components=1 age/age age/age-keygen age/age-plugin-batchpass; \
    rm /tmp/age.tgz
