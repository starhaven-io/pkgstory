# pkgstory

<!-- fleet:block badges -->

[![CI](https://github.com/starhaven-io/pkgstory/actions/workflows/ci.yml/badge.svg)](https://github.com/starhaven-io/pkgstory/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)
[![Data: CC-BY-4.0](https://img.shields.io/badge/Data-CC--BY--4.0-green.svg)](data/LICENSE)

<!-- fleet:end -->

**Every package has a version story.** pkgstory mines a package manager's git
history into a browsable timeline — which version shipped, and when — for every
formula and cask. For formulae, it also records when a bottle became available,
was lost, or returned. When a package is deprecated, disabled, renamed, migrated,
or dropped from the tap (like `terraform` after its BUSL relicense), it says so —
with the date and Homebrew's own reason or target — instead of trailing off at a
stale last version.

**Website:** [pkgstory.dev](https://pkgstory.dev)

The name: **pkg** + **story** — the version *story* of a package; **pkg**, not
*brew*, because it's built to outgrow Homebrew.

`brew log git` runs `git log` on one formula file, on your machine. pkgstory is
the layer that isn't there: commits deduped into real **version events**, casks
included with their own version semantics, the whole catalog searchable, and a
per-package RSS feed for each one. Repology answers *where* a package exists;
pkgstory answers *how its version has changed over time*. Homebrew is the first
source.

## How it works

Every Homebrew version bump is a commit to a single file (`Formula/g/git.rb`,
`Casks/v/visual-studio-code.rb`). The crawler turns that history into a
three-layer index, drawn so the expensive extraction happens exactly once:

- **L0 — commit index.** One streaming pass over git history records every
  commit that touched a package file, keyed by basename so Homebrew's historical
  file relocations don't matter. It stores each commit's `blob_sha`, committer
  timestamp, and integration order. Package state follows first-parent history,
  using each merge's resolved tree, with a few
  [reviewed historical corrections](docs/HISTORY.md); branch commits keep their
  authors but never roll back published state.
- **L1 — snapshots.** The blob at each commit, parsed for `version`, `revision`,
  exact formula bottle tags, and the package's current `deprecate!`/`disable!`
  lifecycle. Richer fields (dependencies, patches) can layer in later by
  re-reading the same blobs — no history re-walk.
- **L2 — version events, bottle intervals, and contributors.** Snapshots collapse
  into a canonical row per `(version, revision)` plus a complete transition stream
  that retains reverts, and one availability interval per formula bottle platform.
  Each interval records the commits that added and
  removed that platform plus the formula version at each boundary. The site
  coalesces staggered architecture jobs from the same formula release when the
  gap is at most seven days, while retaining the exact commit-level intervals
  in D1.
  Commit authors and explicit co-authors collapse into per-package contribution
  summaries; merge commits add none. Automation is classified separately,
  dedicated email fields are hashed, and email-shaped display names are redacted
  before export.

For formulae, a literal `version` takes precedence. The crawler otherwise applies
Homebrew's ordered version detection to the Git tag or, when no tag is declared,
the source URL. For example, Swift's `6.2.4-RELEASE` archive yields `6.2.4`,
while a source archive named `foo-1.2.3-rc1.tar.gz` yields `1.2.3-rc1`.
The commit subject supplies a fallback when the formula provides no version.

Cask timelines record one representative version per commit. History model 3
also reads single-quoted cask versions, recovering releases from older tap files
that previous models skipped, and follows the `if` and `case` conditions on the
macOS release or CPU that those files used. When the DSL declares
platform-specific versions, pkgstory selects the newest matching macOS branch
and prefers Apple Silicon over Intel on that release. It also records Intel-only,
older macOS and Linux-only casks. A change confined to a secondary platform
leaves the representative version unchanged. A package page and its JSON
`versionSelection` field identify histories built with this policy.

Lifecycle state follows the newest macOS release on Apple Silicon for both sources. A
deprecation or disablement declared only for Intel, Linux or an older macOS release
does not mark the package.

A `git ls-tree` pass over the crawl's pinned Git revision reconciles which packages
still exist in the tap. For absent packages, pkgstory consults that revision's tap-root
`formula_renames.json`/`cask_renames.json` and `tap_migrations.json` files before
falling back to a plain deletion — so a rename or cross-tap migration is recorded
with its target instead of being described as removed entirely. Homebrew prunes old
entries from those files, so a full crawl also reads their history: an entry dropped
after the package was last removed still counts.

### Serving it

The site is an Astro app on Cloudflare Workers. Its data access keeps broad
catalog scans out of request handlers:

- **Per-package pages** read one package's rows from **D1** (SQLite at the edge)
  through an indexed query, behind an edge cache.
- **The home page, search index, and sitemap** (`/packages.json`)
  are precomputed into **Workers KV** by the crawler and served as single lookups
  rather than running a D1 catalog scan for each request.

The crawler uses the schedule in
[`trigger/cloudflare.config.ts`](trigger/cloudflare.config.ts). It derives the delta since the
last commit it saw, writes only the new version events and bottle intervals to D1, and
republishes the KV blobs. A small
Cloudflare Worker (`trigger/`) dispatches that schedule. A separately deployed
Worker schedules hourly dispatch-health checks; both workflows keep GitHub
Actions schedules as fallbacks. Deploys ship code, not data, so the site
stays current without a rebuild. Operational procedures
(staleness triage, reseeding, and cache refreshes) live in
[docs/OPERATIONS.md](docs/OPERATIONS.md).

## Data & API

The version-history data is CC-BY-4.0 and served per package alongside the HTML:

- `/<source>/<name>/index.json` — status, current version, lifecycle metadata,
  the version timeline, and formula bottle platform spans. Version timelines
  longer than 500 events use `?page=N`; bottle histories longer than 100 spans
  use `?bottle-page=N`. The HTML page uses the same paging contracts.
- `/<source>/<name>/badge.json` — a [Shields](https://shields.io) endpoint for
  the current packaged version:

  ```md
  ![homebrew](https://img.shields.io/endpoint?url=https%3A%2F%2Fpkgstory.dev%2Fhomebrew-formula%2Fwget%2Fbadge.json)
  ```

- `/<source>/<name>/rss.xml` — that package's update feed.
- `/health.json` — per-source crawl heartbeats; it serves HTTP 503 when either
  expected source is missing or more than two hours stale.

`<source>` is `homebrew-formula` or `homebrew-cask`. Bulk dumps are not
published yet.

## Development

Requires Node 26+ (it runs the TypeScript directly — no build step) and, for
crawling, a local Homebrew clone (`homebrew/core` and/or `homebrew/cask`).
The root, site, and trigger projects deny their current dependency install
scripts; `just npm-policy` verifies all three lockfiles.

```sh
just install                                    # install dependencies
just crawl                                      # build pkgstory.db from a curated demo set
just crawl --formulae git,wget --casks firefox  # or specific packages
just crawl --all                                # authoritatively replace the full catalog
just site-seed-local                            # load pkgstory.db into local D1 + KV
just site-dev                                   # preview the site
just check                                      # complete local gate
```

Run `just install-hooks` once per clone (DCO sign-off + pre-push checks). The
`crawl --d1 local|remote` mode writes deltas straight to Cloudflare D1 and
refreshes the KV cache — it's what the scheduled job runs.

Each full or incremental source crawl pins one commit before reading history,
blobs, presence, and rename metadata. A successful `crawl --all` replaces that
source's complete local slice, so rerunning it cannot retain stale derived rows.
Full crawls build in a private database copy and publish through SQLite's
transactional backup API; a failed or interrupted rebuild leaves the previous
database untouched.

<!-- fleet:block license-section -->

## License

Code is [AGPL-3.0-only](LICENSE). The version-history data, mined from public
git history, is [CC-BY-4.0](data/LICENSE).

<!-- fleet:end -->
