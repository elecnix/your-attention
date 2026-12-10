// The build an inbox runs, as GET /v1/info and the usage reports name it. The core imports nothing outside itself, so
// each platform reads its build where it can and hands it in: the Node build from its package and its checkout
// (src/node/build.ts), the Worker from the package it bundled and the commit its deploy set (src/cloudflare/build.ts).

export interface Build {
  /** The release the package declares, such as 0.1.1. */
  version: string;
  /** The commit the code came from, when the platform knows it. */
  commit?: string;
}

/** What an inbox reports when its platform handed it no build, such as in a test. No release has this version, and
 * the usage collector refuses a report that carries it. */
export const UNKNOWN_BUILD: Build = { version: 'unknown' };

/** The one line `your-attention --version` prints: the release, then the first 8 characters of the commit in parentheses when
 * the build knows it, as the page shows a commit. `GET /v1/info` keeps the full commit. */
export function versionLine(build: Build): string {
  return build.commit ? `${build.version} (${build.commit.slice(0, 8)})` : build.version;
}

/** Which inbox answers at an address: your own, which runs on a computer its user owns, or a hosted one, which runs on
 * the operator's platform. A client reads it from `GET /v1/info` before it sends what only one of them takes, such as a
 * one-time code key, which a hosted inbox seals under an opening secret and your own keeps in a file. */
export type InboxKind = 'own' | 'hosted';
