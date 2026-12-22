import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { buildCommitIndex, buildCommitIndexAll } from "../src/crawl/commit-index.ts";
import { buildPackageContributors } from "../src/crawl/contributors.ts";
import { buildEvents } from "../src/crawl/events.ts";
import {
  computeDelta,
  crawlSince,
  type Delta,
  type PackageDelta,
} from "../src/crawl/incremental.ts";
import { reconcileRemovals } from "../src/crawl/removals.ts";
import { buildSnapshots } from "../src/crawl/snapshot.ts";
import { finalizeLatest, openDb, setCrawlState } from "../src/db/db.ts";
import { headSha } from "../src/git.ts";
import { makeSource } from "../src/sources/index.ts";
import {
  cleanupFixtures,
  fakeBrewBin,
  formula,
  GIT_ENV,
  T0,
  TapRepo,
  trackFixture,
} from "./helpers/tap.ts";

afterAll(cleanupFixtures);

function runCli(args: string[], tap: TapRepo): string {
  const fakeBin = fakeBrewBin();
  return execFileSync(process.execPath, ["src/cli.ts", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...GIT_ENV,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      PKGSTORY_TEST_TAP: tap.dir,
    },
  });
}

function firstPackage(delta: Delta): PackageDelta {
  const pkg = delta.packages[0];
  if (!pkg) throw new Error("expected the delta to contain a package");
  return pkg;
}

function packageNamed(delta: Delta, name: string): PackageDelta {
  const pkg = delta.packages.find((p) => p.name === name);
  if (!pkg) throw new Error(`expected the delta to contain ${name}`);
  return pkg;
}

function versionlessFormula(extra = ""): string {
  return `class Foo < Formula
  stable do
    url "https://example.com/download"
  end
${extra}end
`;
}

describe("buildCommitIndexAll", () => {
  it("indexes package files from the whole streamed history", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("README.md", "fixture\n");
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("add foo");
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.write("Formula/b/bar.rb", formula("bar", "2.0"));
    tap.commit("update packages");
    tap.write("README.md", "fixture docs\n");
    tap.commit("update docs");

    await expect(buildCommitIndexAll(db, tap.source)).resolves.toEqual({
      commits: 3,
      rows: 3,
      packages: 2,
    });
    expect(
      db
        .prepare(
          `SELECT p.name, COUNT(*) AS commits
             FROM commit_index ci JOIN packages p ON p.id = ci.package_id
            GROUP BY p.id ORDER BY p.name`,
        )
        .all(),
    ).toEqual([
      { name: "bar", commits: 1 },
      { name: "foo", commits: 2 },
    ]);
    expect(
      db
        .prepare(
          `SELECT p.name, COUNT(*) AS contributors
             FROM commit_contributors cc JOIN packages p ON p.id = cc.package_id
            GROUP BY p.id ORDER BY p.name`,
        )
        .all(),
    ).toEqual([
      { name: "bar", contributors: 1 },
      { name: "foo", contributors: 2 },
    ]);
    db.close();
  });

  it("does not persist an email-shaped author name", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("add foo", undefined, "leak@example.com <author@example.com>");

    await buildCommitIndexAll(db, tap.source);
    expect(db.prepare("SELECT author FROM commit_index").get()).toEqual({
      author: "Unknown contributor",
    });
    db.close();
  });

  it("retains the live blob when one commit relocates and changes a package", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    tap.git("rm", "-q", "Formula/foo.rb");
    tap.write("Formula/f/foo.rb", formula("foo", "2.0"));
    const relocated = tap.commit("foo 2.0: shard formula");

    await buildCommitIndexAll(db, tap.source);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);

    expect(
      db
        .prepare("SELECT status, blob_sha FROM commit_index WHERE commit_sha = ?")
        .get(relocated.sha),
    ).toEqual({ status: "A", blob_sha: tap.git("rev-parse", `${relocated.sha}:Formula/f/foo.rb`) });
    expect(db.prepare("SELECT latest_version FROM packages WHERE name = 'foo'").get()).toEqual({
      latest_version: "2.0",
    });
    db.close();
  });
});

function caskSource(tap: TapRepo) {
  return makeSource(
    { id: "homebrew-cask", label: "Test casks", tap: "test/cask", dir: "Casks", kind: "cask" },
    tap.dir,
  );
}

describe("cask platform history", () => {
  it("keeps full and incremental versions aligned when current and legacy macOS branches move independently", async () => {
    const tap = new TapRepo();
    const source = caskSource(tap);
    const write = (legacy: string, current: string) =>
      tap.write(
        "Casks/a/app.rb",
        `cask "app" do
  on_monterey :or_older do
    version "${legacy}"
  end
  on_ventura :or_newer do
    version "${current}"
  end
end`,
      );
    const seed = async () => {
      const db = openDb(":memory:");
      await buildCommitIndexAll(db, source);
      buildSnapshots(db, source);
      buildEvents(db, source);
      finalizeLatest(db, source.id);
      setCrawlState(db, source.id, headSha(tap.dir), T0);
      return db;
    };
    write("1.4", "4.1");
    tap.commit("app 4.1");
    const incremental = await seed();
    write("1.5", "4.1");
    tap.commit("app 1.5");
    write("1.5", "5.2");
    tap.commit("app 5.2");
    crawlSince(incremental, source, T0 + 100);
    for (const db of [incremental, await seed()]) {
      expect(
        db.prepare("SELECT version FROM version_changes ORDER BY history_order").all(),
      ).toEqual([{ version: "4.1" }, { version: "5.2" }]);
      expect(db.prepare("SELECT latest_version FROM packages").get()).toEqual({
        latest_version: "5.2",
      });
      db.close();
    }
  });
});

describe("buildCommitIndex curated paths", () => {
  it("finds a cask that historically occupied a noncanonical one-character shard", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const source = caskSource(tap);

    tap.write("Casks/c/kuaitie.rb", 'cask "kuaitie" do\n  version "3.5.0"\nend\n');
    tap.commit("add kuaitie in historical shard");

    expect(await buildCommitIndex(db, source, ["kuaitie"])).toBe(1);
    expect(
      db
        .prepare("SELECT p.name FROM commit_index ci JOIN packages p ON p.id = ci.package_id")
        .get(),
    ).toEqual({ name: "kuaitie" });
    db.close();
  });
});

describe("computeDelta (against a real git repo)", () => {
  it("rejects a cursor from rewritten history before deriving a delta", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const base = tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "2.0"));
    const cursor = tap.commit("foo 2.0");
    tap.git("reset", "--hard", base.sha);
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1");
    expect(() => computeDelta(tap.source, cursor.sha)).toThrow("rebuild and reseed");
  });

  it("parses a version bump since the cursor", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const cursor = tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    const bump = tap.commit("foo 1.1");

    const delta = computeDelta(tap.source, cursor.sha);
    expect(delta.head).toBe(bump.sha);
    expect(delta.commits).toBe(1);
    expect(delta.packages).toHaveLength(1);
    const pkg = firstPackage(delta);
    expect(pkg.name).toBe("foo");
    expect(pkg.touches).toEqual([
      {
        version: "1.1",
        revision: 0,
        bottled: false,
        bottleTags: [],
        at: bump.at,
        sha: bump.sha,
        subject: "foo 1.1",
      },
    ]);
    expect(pkg.removed).toBeNull();
    expect(pkg.lifecycle).toEqual({ deprecate: null, disable: null });
  });

  it("keeps versionless live touches for independent bottle-state derivation", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", versionlessFormula());
    const cursor = tap.commit("foo: new formula");
    tap.write("Formula/f/foo.rb", versionlessFormula('  bottle do\n    sha1 "abc"\n  end\n'));
    const bottled = tap.commit("foo: add bottle");

    expect(firstPackage(computeDelta(tap.source, cursor.sha)).touches).toEqual([
      {
        version: null,
        revision: 0,
        bottled: true,
        bottleTags: ["legacy"],
        at: bottled.at,
        sha: bottled.sha,
        subject: "foo: add bottle",
      },
    ]);
  });

  it("reports nothing when the cursor is at HEAD", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const head = tap.commit("foo 1.0");
    expect(computeDelta(tap.source, head.sha)).toEqual({
      head: head.sha,
      commits: 0,
      packages: [],
    });
  });

  it("does not flag a relocation (delete + add in one commit) as a removal", () => {
    const tap = new TapRepo();
    tap.write("Formula/foo.rb", formula("foo", "1.0"));
    const cursor = tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.git("rm", "-q", "Formula/foo.rb");
    tap.commit("foo: relocate to Formula/f/");

    const pkg = firstPackage(computeDelta(tap.source, cursor.sha));
    expect(pkg.removed).toBeNull();
    // The post-move blob still parses, so the relocation contributes a touch.
    expect(pkg.touches.map((t) => t.version)).toEqual(["1.0"]);
  });

  it("flags a deletion with the removing commit and keeps lifecycle untouched", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const cursor = tap.commit("foo 1.0");
    tap.git("rm", "-q", "Formula/f/foo.rb");
    const rm = tap.commit("foo: delete");

    const pkg = firstPackage(computeDelta(tap.source, cursor.sha));
    expect(pkg.removed).toEqual({ at: rm.at, commit: rm.sha, renamedTo: null, migratedTo: null });
    expect(pkg.touches).toEqual([
      {
        version: null,
        revision: 0,
        bottled: false,
        bottleTags: [],
        at: rm.at,
        sha: rm.sha,
        subject: "foo: delete",
      },
    ]);
    expect(pkg.lifecycle).toBeNull(); // no live blob in the window — leave columns alone
  });

  it("marks deletions as renames or migrations from root metadata", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.write("Formula/o/oldapp.rb", formula("oldapp", "2.0"));
    const cursor = tap.commit("add old names");

    tap.write("Formula/b/bar.rb", formula("bar", "1.1"));
    tap.git("rm", "-q", "Formula/f/foo.rb");
    tap.git("rm", "-q", "Formula/o/oldapp.rb");
    tap.write("formula_renames.json", JSON.stringify({ foo: "bar" }));
    tap.write("tap_migrations.json", JSON.stringify({ oldapp: "homebrew/cask/oldapp" }));
    const rm = tap.commit("rename foo and migrate oldapp");
    tap.write("formula_renames.json", JSON.stringify({ foo: "stale-working-tree-value" }));

    const delta = computeDelta(tap.source, cursor.sha);
    expect(packageNamed(delta, "foo").removed).toEqual({
      at: rm.at,
      commit: rm.sha,
      renamedTo: "bar",
      migratedTo: null,
    });
    expect(packageNamed(delta, "oldapp").removed).toEqual({
      at: rm.at,
      commit: rm.sha,
      renamedTo: null,
      migratedTo: "homebrew/cask/oldapp",
    });
    expect(packageNamed(delta, "bar").removed).toBeNull();
  });

  it("captures deprecate!/disable! stanzas from the latest live blob", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const cursor = tap.commit("foo 1.0");
    tap.write(
      "Formula/f/foo.rb",
      formula("foo", "1.0", '  deprecate! date: "2026-01-02", because: :unmaintained\n'),
    );
    tap.commit("foo: deprecate");

    const pkg = firstPackage(computeDelta(tap.source, cursor.sha));
    expect(pkg.lifecycle).toEqual({
      deprecate: { date: "2026-01-02", reason: "is not maintained upstream" },
      disable: null,
    });
  });

  it("clears a removal when the package is re-added later in the window", () => {
    const tap = new TapRepo();
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const cursor = tap.commit("foo 1.0");
    tap.git("rm", "-q", "Formula/f/foo.rb");
    tap.commit("foo: delete");
    tap.write("Formula/f/foo.rb", formula("foo", "1.2"));
    tap.commit("foo 1.2");

    const pkg = firstPackage(computeDelta(tap.source, cursor.sha));
    expect(pkg.removed).toBeNull();
    expect(pkg.touches.map((t) => t.version)).toEqual([null, "1.2"]);
  });
});

describe("crawlSince (seed → incremental cycle on one db)", () => {
  it("makes repeated full crawls authoritative and ignores decoy roots", () => {
    const tap = new TapRepo();
    const dbDir = mkdtempSync(join(tmpdir(), "pkgstory-full-db-"));
    trackFixture(dbDir);
    const dbPath = join(dbDir, "full.db");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.write("docs/Formula/decoy.rb", formula("decoy", "9.9"));
    tap.commit("seed");
    runCli(["crawl", "--all", "--db", dbPath, "--source", "homebrew-formula"], tap);

    const seeded = openDb(dbPath);
    seeded.exec("INSERT INTO packages (source, name) VALUES ('homebrew-formula', 'ghost')");
    seeded.close();

    runCli(["crawl", "--all", "--db", dbPath, "--source", "homebrew-formula"], tap);
    const rebuilt = openDb(dbPath);
    expect(
      rebuilt
        .prepare("SELECT name FROM packages WHERE source = ? ORDER BY name")
        .all(tap.source.id),
    ).toEqual([{ name: "foo" }]);
    expect(rebuilt.prepare("SELECT COUNT(*) AS n FROM version_changes").get()).toEqual({ n: 1 });
    rebuilt.close();
  });

  it("keeps the last good database when a full crawl fails", () => {
    const tap = new TapRepo();
    const dbDir = mkdtempSync(join(tmpdir(), "pkgstory-full-rollback-"));
    trackFixture(dbDir);
    const dbPath = join(dbDir, "full.db");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const seeded = tap.commit("foo 1.0");
    runCli(["crawl", "--all", "--db", dbPath, "--source", "homebrew-formula"], tap);

    tap.write("Formula/f/foo.rb", formula("foo", "2.0", "  revision 9_007_199_254_740_992\n"));
    tap.commit("foo 2.0 with unsafe revision");
    expect(() =>
      runCli(["crawl", "--all", "--db", dbPath, "--source", "homebrew-formula"], tap),
    ).toThrow();

    const preserved = openDb(dbPath);
    expect(
      preserved
        .prepare(
          `SELECT p.latest_version, cs.mainline_sha
             FROM packages p JOIN crawl_state cs ON cs.source = p.source
            WHERE p.name = 'foo'`,
        )
        .get(),
    ).toEqual({ latest_version: "1.0", mainline_sha: seeded.sha });
    preserved.close();
    expect(readdirSync(dbDir).filter((name) => name.startsWith(".pkgstory-staging-"))).toEqual([]);
  });

  it("does not treat a demo crawl as an incremental seed", () => {
    const tap = new TapRepo();
    const dbDir = mkdtempSync(join(tmpdir(), "pkgstory-db-"));
    trackFixture(dbDir);
    const dbPath = join(dbDir, "demo.db");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");

    const demo = runCli(
      ["crawl", "--db", dbPath, "--source", "homebrew-formula", "--formulae", "foo"],
      tap,
    );
    expect(demo).toContain("pkgstory crawl");

    const db = openDb(dbPath);
    expect(db.prepare("SELECT source, last_sha FROM crawl_state").all()).toEqual([]);
    expect(db.prepare("SELECT source, seeded_at_sha FROM contributor_seeds").all()).toEqual([]);
    db.close();

    const since = runCli(["crawl", "--db", dbPath, "--source", "homebrew-formula", "--since"], tap);
    expect(since).toContain("no cursor");

    const checked = openDb(dbPath);
    expect(checked.prepare("SELECT source, last_sha FROM crawl_state").all()).toEqual([]);
    checked.close();
  });

  it("folds new commits into events, latest, lifecycle, and removal state", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;

    // Seed: two versions, full pipeline, cursor at HEAD.
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    // Window 1: a real bump, a no-op touch, then a deprecated bump.
    tap.write("Formula/f/foo.rb", formula("foo", "1.2"));
    tap.commit("foo 1.2");
    tap.write("Formula/f/foo.rb", formula("foo", "1.2", "  # rebuild, same version\n"));
    tap.commit("foo: rebuild bottle");
    tap.write(
      "Formula/f/foo.rb",
      formula("foo", "1.3", '  deprecate! date: "2026-02-03", because: "is replaced by bar"\n'),
    );
    tap.commit("foo 1.3");

    const r1 = crawlSince(db, tap.source, now + 1);
    expect(r1.status).toBe("ok");
    expect(r1.events).toBe(2); // 1.2 and 1.3 — the rebuild folds out

    const pkg = () =>
      db
        .prepare(
          `SELECT latest_version, event_count, deprecate_date, deprecate_reason,
                  removed_at, removed_commit
             FROM packages WHERE source = ? AND name = 'foo'`,
        )
        .get(tap.source.id) as Record<string, unknown>;
    expect(pkg()).toMatchObject({
      latest_version: "1.3",
      event_count: 4,
      deprecate_date: "2026-02-03",
      deprecate_reason: "is replaced by bar",
      removed_at: null,
    });

    // Window 2: deletion → removed, lifecycle (the "why") preserved.
    tap.git("rm", "-q", "Formula/f/foo.rb");
    const rm = tap.commit("foo: delete");
    const r2 = crawlSince(db, tap.source, now + 2);
    expect(r2.status).toBe("ok");
    expect(r2.events).toBe(0);
    expect(pkg()).toMatchObject({
      latest_version: "1.3",
      removed_at: rm.at,
      removed_commit: rm.sha,
      deprecate_date: "2026-02-03",
    });

    // Window 3: re-added → reinstated with a fresh version event.
    tap.write("Formula/f/foo.rb", formula("foo", "1.4"));
    tap.commit("foo 1.4");
    const r3 = crawlSince(db, tap.source, now + 3);
    expect(r3.events).toBe(1);
    expect(pkg()).toMatchObject({ latest_version: "1.4", removed_at: null, event_count: 5 });

    // Idle: heartbeat only.
    expect(crawlSince(db, tap.source, now + 4).status).toBe("up-to-date");
    const state = db
      .prepare("SELECT last_crawled_at FROM crawl_state WHERE source = ?")
      .get(tap.source.id) as { last_crawled_at: number };
    expect(state.last_crawled_at).toBe(now + 4);
    db.close();
  });

  it("records bottle gains, losses, and regains without counting rebuilds", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;
    const bottle = (digest: string) =>
      `  bottle do\n    sha256 cellar: :any_skip_relocation, arm64_tahoe: "${digest}"\n  end\n`;

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle("aaa")));
    const gained = tap.commit("foo: add bottle");
    tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle("bbb")));
    tap.commit("foo: rebuild bottle");

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    expect(
      db
        .prepare(
          "SELECT bottled, version, changed_at, commit_sha FROM bottle_events ORDER BY changed_at",
        )
        .all(),
    ).toEqual([{ bottled: 1, version: "1.0", changed_at: gained.at, commit_sha: gained.sha }]);

    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    const lost = tap.commit("foo 1.1");
    tap.write("Formula/f/foo.rb", formula("foo", "1.1", bottle("ccc")));
    const regained = tap.commit("foo: bottle 1.1");

    expect(crawlSince(db, tap.source, now + 1)).toMatchObject({ status: "ok", events: 1 });
    expect(
      db
        .prepare(
          "SELECT bottled, version, changed_at, commit_sha FROM bottle_events ORDER BY changed_at",
        )
        .all(),
    ).toEqual([
      { bottled: 1, version: "1.0", changed_at: gained.at, commit_sha: gained.sha },
      { bottled: 0, version: "1.1", changed_at: lost.at, commit_sha: lost.sha },
      { bottled: 1, version: "1.1", changed_at: regained.at, commit_sha: regained.sha },
    ]);
    expect(
      db
        .prepare("SELECT latest_bottled, bottle_event_count FROM packages WHERE name = 'foo'")
        .get(),
    ).toEqual({ latest_bottled: 1, bottle_event_count: 3 });

    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM bottle_events WHERE package_id = 1").get(),
    ).toEqual({ count: 3 });
    db.close();
  });

  it("tracks independent platform intervals and closes them when bottles disappear", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;
    const bottle = (tags: string[]) =>
      `  bottle do\n${tags.map((tag) => `    sha256 cellar: :any, ${tag}: "aaa"`).join("\n")}\n  end\n`;

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle(["arm64_sonoma", "sonoma"])));
    const firstBottled = tap.commit("foo: bottle Sonoma");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle(["arm64_sonoma"])));
    const intelRemoved = tap.commit("foo: remove Intel Sonoma bottle");
    tap.git("rm", "-q", "Formula/f/foo.rb");
    const formulaRemoved = tap.commit("foo: remove formula");
    expect(crawlSince(db, tap.source, now + 1)).toMatchObject({ status: "ok", events: 0 });

    const intervals = () =>
      db
        .prepare(
          `SELECT tag, started_at, started_commit, ended_at, ended_commit
                  , started_version, started_revision, ended_version, ended_revision
             FROM bottle_intervals ORDER BY tag`,
        )
        .all();
    const expected = [
      {
        tag: "arm64_sonoma",
        started_at: firstBottled.at,
        started_commit: firstBottled.sha,
        started_version: "1.0",
        started_revision: 0,
        ended_at: formulaRemoved.at,
        ended_commit: formulaRemoved.sha,
        ended_version: null,
        ended_revision: 0,
      },
      {
        tag: "sonoma",
        started_at: firstBottled.at,
        started_commit: firstBottled.sha,
        started_version: "1.0",
        started_revision: 0,
        ended_at: intelRemoved.at,
        ended_commit: intelRemoved.sha,
        ended_version: "1.0",
        ended_revision: 0,
      },
    ];
    expect(intervals()).toEqual(expected);
    expect(
      db
        .prepare(
          "SELECT latest_bottle_tags, bottle_interval_count FROM packages WHERE name = 'foo'",
        )
        .get(),
    ).toEqual({ latest_bottle_tags: "[]", bottle_interval_count: 2 });

    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    expect(intervals()).toEqual(expected);
    db.close();
  });

  it("does not create legacy intervals for empty bottle blocks", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const bottle = '  bottle do\n    sha1 "aaa" => :yosemite\n  end\n';

    tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle));
    const firstBottled = tap.commit("foo: bottle 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "1.0", "  revision 1\n\n  bottle do\n  end\n"));
    const emptied = tap.commit("foo: empty bottle block", T0 + 5000);
    tap.write("Formula/f/foo.rb", formula("foo", "1.0", `  revision 1\n\n${bottle}`));
    const rebottled = tap.commit("foo: bottle 1.0_1", T0 + 5000);

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);

    expect(
      db
        .prepare(
          `SELECT tag, started_commit, ended_commit
             FROM bottle_intervals ORDER BY started_at, id`,
        )
        .all(),
    ).toEqual([
      { tag: "yosemite", started_commit: firstBottled.sha, ended_commit: emptied.sha },
      { tag: "yosemite", started_commit: rebottled.sha, ended_commit: null },
    ]);
    expect(
      db
        .prepare("SELECT latest_bottled, latest_bottle_tags FROM packages WHERE name = 'foo'")
        .get(),
    ).toEqual({ latest_bottled: 1, latest_bottle_tags: '["yosemite"]' });
    db.close();
  });

  it.each([T0 + 2000, T0 - 1000])(
    "keeps replayed bottle intervals correct with transition time %s",
    async (transitionAt) => {
      const tap = new TapRepo();
      const db = openDb(":memory:");
      const now = T0 + 999000;
      const bottle = '  bottle do\n    sha256 cellar: :any, arm64_sonoma: "aaa"\n  end\n';

      tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle));
      const cursor = tap.commit("foo: bottled");
      await buildCommitIndex(db, tap.source, ["foo"]);
      buildSnapshots(db, tap.source);
      buildEvents(db, tap.source);
      finalizeLatest(db, tap.source.id);
      setCrawlState(db, tap.source.id, cursor.sha, now);

      tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
      const lost = tap.commit("foo: bottle lost", transitionAt);
      tap.write("Formula/f/foo.rb", formula("foo", "1.1", bottle));
      const regained = tap.commit("foo: bottle restored", transitionAt);

      const intervals = () =>
        db
          .prepare(
            `SELECT tag, started_at, started_commit, ended_at, ended_commit
                  , started_version, started_revision, ended_version, ended_revision
             FROM bottle_intervals ORDER BY id`,
          )
          .all();
      const expected = [
        {
          tag: "arm64_sonoma",
          started_at: cursor.at,
          started_commit: cursor.sha,
          started_version: "1.0",
          started_revision: 0,
          ended_at: lost.at,
          ended_commit: lost.sha,
          ended_version: "1.1",
          ended_revision: 0,
        },
        {
          tag: "arm64_sonoma",
          started_at: regained.at,
          started_commit: regained.sha,
          started_version: "1.1",
          started_revision: 0,
          ended_at: null,
          ended_commit: null,
          ended_version: null,
          ended_revision: null,
        },
      ];

      expect(crawlSince(db, tap.source, now + 1)).toMatchObject({ status: "ok", events: 1 });
      expect(intervals()).toEqual(expected);

      setCrawlState(db, tap.source.id, cursor.sha, now + 2);
      expect(crawlSince(db, tap.source, now + 3)).toMatchObject({ status: "ok", events: 0 });
      expect(intervals()).toEqual(expected);
      expect(
        db
          .prepare("SELECT COUNT(*) AS count FROM bottle_intervals WHERE ended_at < started_at")
          .get(),
      ).toEqual({ count: transitionAt < cursor.at ? 1 : 0 });
      expect(
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM (
             SELECT package_id, tag FROM bottle_intervals
              WHERE ended_at IS NULL GROUP BY package_id, tag HAVING COUNT(*) > 1
           )`,
          )
          .get(),
      ).toEqual({ count: 0 });
      buildSnapshots(db, tap.source);
      buildEvents(db, tap.source);
      expect(intervals()).toEqual(expected);
      db.close();
    },
  );

  it("keeps full and incremental bottle history identical for versionless formulae", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;

    tap.write("Formula/f/foo.rb", versionlessFormula());
    tap.commit("foo: new formula");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    tap.write("Formula/f/foo.rb", versionlessFormula('  bottle do\n    sha1 "abc"\n  end\n'));
    const gained = tap.commit("foo: add bottle");
    expect(crawlSince(db, tap.source, now + 1)).toMatchObject({ status: "ok", events: 0 });

    const bottleState = () =>
      db
        .prepare(
          `SELECT p.latest_version, p.latest_bottled, p.bottle_event_count,
                  be.version, be.bottled, be.commit_sha
             FROM packages p LEFT JOIN bottle_events be ON be.package_id = p.id
            WHERE p.name = 'foo'`,
        )
        .all();
    const expected = [
      {
        latest_version: null,
        latest_bottled: 1,
        bottle_event_count: 1,
        version: null,
        bottled: 1,
        commit_sha: gained.sha,
      },
    ];
    expect(bottleState()).toEqual(expected);

    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    expect(bottleState()).toEqual(expected);
    db.close();
  });

  it("does not invent bottle history when migrating an existing unknown baseline", () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;

    tap.write("Formula/f/foo.rb", versionlessFormula('  bottle do\n    sha1 "abc"\n  end\n'));
    tap.commit("foo: existing bottled formula");
    db.prepare("INSERT INTO packages (source, name) VALUES (?, 'foo')").run(tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    tap.write(
      "Formula/f/foo.rb",
      versionlessFormula('  # metadata\n  bottle do\n    sha1 "abc"\n  end\n'),
    );
    tap.commit("foo: metadata touch");
    expect(crawlSince(db, tap.source, now + 1)).toMatchObject({ status: "ok", events: 0 });

    expect(
      db
        .prepare("SELECT latest_bottled, bottle_event_count FROM packages WHERE name = 'foo'")
        .get(),
    ).toEqual({ latest_bottled: 1, bottle_event_count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM bottle_events").get()).toEqual({ count: 0 });
    db.close();
  });

  it("records a formula that is bottled in its first historical snapshot", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const bottle =
      '  bottle do\n    sha256 cellar: :any_skip_relocation, arm64_tahoe: "aaa"\n  end\n';

    tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle));
    const introduced = tap.commit("foo 1.0");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);

    expect(
      db
        .prepare(
          `SELECT be.bottled, be.changed_at, be.commit_sha
             FROM bottle_events be JOIN packages p ON p.id = be.package_id
            WHERE p.name = 'foo'`,
        )
        .get(),
    ).toEqual({ bottled: 1, changed_at: introduced.at, commit_sha: introduced.sha });
    db.close();
  });

  it("rolls back an authoritative event rebuild when a snapshot is malformed", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    db.prepare("UPDATE snapshots SET bottle_tags = 'not-json'").run();

    expect(() => buildEvents(db, tap.source)).toThrow();
    expect(db.prepare("SELECT version FROM version_events").all()).toEqual([{ version: "1.0" }]);
    db.close();
  });

  it("orders same-second commits by parent order, not insertion order", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    // Two version-changing commits in the same epoch second.
    const tied = T0 + 5000;
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1", tied);
    tap.write("Formula/f/foo.rb", formula("foo", "1.2"));
    tap.commit("foo 1.2", tied);

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);

    const row = db.prepare("SELECT latest_version FROM packages WHERE name = 'foo'").get() as {
      latest_version: string;
    };
    expect(row.latest_version).toBe("1.2"); // the child commit, despite the timestamp tie
    db.close();
  });

  it("orders backdated commits by topology and records their committer dates", async () => {
    const tap = new TapRepo();
    const incremental = openDb(":memory:");
    const now = T0 + 999000;
    const bottle = '  bottle do\n    sha256 cellar: :any, sonoma: "aaa"\n  end\n';

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const introduced = tap.commit("foo 1.0");
    await buildCommitIndex(incremental, tap.source, ["foo"]);
    buildSnapshots(incremental, tap.source);
    buildEvents(incremental, tap.source);
    finalizeLatest(incremental, tap.source.id);
    setCrawlState(incremental, tap.source.id, introduced.sha, now);

    tap.write("Formula/f/foo.rb", formula("foo", "1.0", bottle));
    const bottled = tap.commit("foo: bottle Sonoma");
    tap.write("Formula/f/foo.rb", formula("foo", "1.1", bottle));
    const backdated = tap.commitWithAuthorDate("foo 1.1", T0 - 86400);
    expect(backdated.at).toBeGreaterThan(bottled.at);

    expect(crawlSince(incremental, tap.source, now + 1)).toMatchObject({
      status: "ok",
      events: 1,
    });

    const state = (db: DatabaseSync) => ({
      package: db
        .prepare(
          "SELECT latest_version, latest_at, latest_bottle_tags, event_count, bottle_interval_count FROM packages WHERE name = 'foo'",
        )
        .get(),
      versions: db
        .prepare(
          "SELECT version, introduced_at, commit_sha FROM version_events ORDER BY introduced_at",
        )
        .all(),
      bottles: db
        .prepare(
          "SELECT tag, started_at, started_commit, ended_at, ended_commit FROM bottle_intervals ORDER BY id",
        )
        .all(),
    });
    const expected = {
      package: {
        latest_version: "1.1",
        latest_at: backdated.at,
        latest_bottle_tags: '["sonoma"]',
        event_count: 2,
        bottle_interval_count: 1,
      },
      versions: [
        { version: "1.0", introduced_at: introduced.at, commit_sha: introduced.sha },
        { version: "1.1", introduced_at: backdated.at, commit_sha: backdated.sha },
      ],
      bottles: [
        {
          tag: "sonoma",
          started_at: bottled.at,
          started_commit: bottled.sha,
          ended_at: null,
          ended_commit: null,
        },
      ],
    };
    expect(state(incremental)).toEqual(expected);

    const full = openDb(":memory:");
    await buildCommitIndexAll(full, tap.source);
    buildSnapshots(full, tap.source);
    buildEvents(full, tap.source);
    finalizeLatest(full, tap.source.id);
    expect(state(full)).toEqual(expected);

    expect(
      full.prepare("SELECT committed_at FROM commit_index WHERE commit_sha = ?").get(backdated.sha),
    ).toEqual({ committed_at: backdated.at });
    incremental.close();
    full.close();
  });

  it("reports a downgraded version with the revert time", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "2.0"));
    tap.commit("foo 2.0");
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const reverted = tap.commit("foo: revert to 1.0");

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);

    expect(
      db
        .prepare(
          "SELECT latest_version, latest_revision, latest_at, event_count FROM packages WHERE name = 'foo'",
        )
        .get(),
    ).toEqual({
      latest_version: "1.0",
      latest_revision: 0,
      latest_at: reverted.at,
      event_count: 2,
    });
    db.close();
  });

  it("keeps incremental and full current state identical after a downgrade", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    tap.write("Formula/f/foo.rb", formula("foo", "2.0"));
    tap.commit("foo 2.0");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    const reverted = tap.commit("foo: revert to 1.0");
    expect(crawlSince(db, tap.source, now + 1).status).toBe("ok");

    const current = () =>
      db
        .prepare(
          "SELECT latest_version, latest_revision, latest_at, event_count FROM packages WHERE name = 'foo'",
        )
        .get();
    const expected = {
      latest_version: "1.0",
      latest_revision: 0,
      latest_at: reverted.at,
      event_count: 2,
    };
    expect(current()).toEqual(expected);

    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    expect(current()).toEqual(expected);
    db.close();
  });

  it("selects the child snapshot when a same-second commit downgrades", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    const tied = T0 + 5000;
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1", tied);
    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo: revert to 1.0", tied);

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);

    expect(db.prepare("SELECT latest_version FROM packages WHERE name = 'foo'").get()).toEqual({
      latest_version: "1.0",
    });
    expect(
      db
        .prepare(
          "SELECT version FROM version_changes ORDER BY changed_at DESC, history_order DESC LIMIT 2",
        )
        .all(),
    ).toEqual([{ version: "1.0" }, { version: "1.1" }]);
    db.close();
  });

  it("keeps same-second ordering intact when an L2 rebuild follows incremental crawls", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    // Both bumps land in one window at the same second, so only insertion order
    // separates them.
    const tied = T0 + 5000;
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1", tied);
    tap.write("Formula/f/foo.rb", formula("foo", "1.2"));
    tap.commit("foo 1.2", tied);
    expect(crawlSince(db, tap.source, now + 1).events).toBe(2);

    const sameSecondChanges = () =>
      db
        .prepare(
          "SELECT version FROM version_changes ORDER BY changed_at DESC, history_order DESC LIMIT 2",
        )
        .all();
    expect(sameSecondChanges()).toEqual([{ version: "1.2" }, { version: "1.1" }]);

    const latest = () =>
      (
        db.prepare("SELECT latest_version FROM packages WHERE name = 'foo'").get() as {
          latest_version: string;
        }
      ).latest_version;
    expect(latest()).toBe("1.2");

    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    expect(latest()).toBe("1.2"); // the child commit still wins the tie
    expect(sameSecondChanges()).toEqual([{ version: "1.2" }, { version: "1.1" }]);
    db.close();
  });

  it("clears rename metadata when an incrementally removed package is re-added", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");
    const now = T0 + 999000;

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), now);

    tap.git("rm", "-q", "Formula/f/foo.rb");
    tap.write("formula_renames.json", JSON.stringify({ foo: "bar" }));
    const rm = tap.commit("foo: rename to bar");
    crawlSince(db, tap.source, now + 1);

    const removed = db
      .prepare("SELECT removed_at, renamed_to, migrated_to FROM packages WHERE name = 'foo'")
      .get() as Record<string, unknown>;
    expect(removed).toMatchObject({ removed_at: rm.at, renamed_to: "bar", migrated_to: null });

    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1 restored");
    crawlSince(db, tap.source, now + 2);

    const restored = db
      .prepare(
        "SELECT removed_at, removed_commit, renamed_to, migrated_to FROM packages WHERE name = 'foo'",
      )
      .get() as Record<string, unknown>;
    expect(restored).toEqual({
      removed_at: null,
      removed_commit: null,
      renamed_to: null,
      migrated_to: null,
    });
    db.close();
  });
});

describe("formula contributors", () => {
  it("re-crawling does not leave a commit linked under a stale contributor key", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0", undefined, "BrewTestBot <ops@brew.sh>");

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildPackageContributors(db, tap.source, ["foo"]);

    // Stand in for a change to how contributor_key is derived: the same commit,
    // re-linked under a different key. Without a clear, INSERT OR IGNORE keeps both
    // and the contributor aggregates into two identical cards.
    db.exec(
      "INSERT INTO contributors (contributor_key, display_name, github_login, is_bot, last_seen_at) VALUES ('stale:brewtestbot', 'BrewTestBot', NULL, 1, 1)",
    );
    db.exec("UPDATE commit_contributors SET contributor_key = 'stale:brewtestbot'");

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildPackageContributors(db, tap.source, ["foo"]);

    expect(
      db
        .prepare(
          `SELECT c.display_name, pc.touch_count FROM package_contributors pc
             JOIN contributors c ON c.contributor_key = pc.contributor_key
             JOIN packages p ON p.id = pc.package_id
            WHERE p.name = 'foo'`,
        )
        .all(),
    ).toEqual([{ display_name: "BrewTestBot", touch_count: 1 }]);
    db.close();
  });

  it("aggregates authors, co-authors, bots, and metadata-only incremental touches", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0", undefined, "Alice <1+alice@users.noreply.github.com>");
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit(
      "foo 1.1\n\nCo-authored-by: Bob <2+bob@users.noreply.github.com>",
      undefined,
      "BrewTestBot <1589480+BrewTestBot@users.noreply.github.com>",
    );

    await buildCommitIndex(db, tap.source, ["foo"]);
    buildSnapshots(db, tap.source);
    buildEvents(db, tap.source);
    buildPackageContributors(db, tap.source, ["foo"]);
    finalizeLatest(db, tap.source.id);
    setCrawlState(db, tap.source.id, headSha(tap.dir), T0 + 900000);
    expect(db.prepare("SELECT COUNT(*) AS count FROM contributor_seeds").get()).toEqual({
      count: 0,
    });

    const rows = () =>
      db
        .prepare(
          `SELECT c.display_name, c.github_login, c.is_bot,
                  pc.touch_count, pc.version_count
             FROM package_contributors pc
             JOIN contributors c ON c.contributor_key = pc.contributor_key
             JOIN packages p ON p.id = pc.package_id
            WHERE p.name = 'foo'
            ORDER BY c.display_name`,
        )
        .all() as Record<string, unknown>[];
    expect(rows()).toEqual([
      {
        display_name: "Alice",
        github_login: "alice",
        is_bot: 0,
        touch_count: 1,
        version_count: 1,
      },
      {
        display_name: "Bob",
        github_login: "bob",
        is_bot: 0,
        touch_count: 1,
        version_count: 1,
      },
      {
        display_name: "BrewTestBot",
        github_login: "brewtestbot",
        is_bot: 1,
        touch_count: 1,
        version_count: 1,
      },
    ]);

    tap.write("Formula/f/foo.rb", formula("foo", "1.1", "  # metadata only\n"));
    tap.commit("foo: adjust metadata", undefined, "Carol <3+carol@users.noreply.github.com>");
    expect(crawlSince(db, tap.source, T0 + 900001).events).toBe(0);

    expect(rows()).toContainEqual({
      display_name: "Carol",
      github_login: "carol",
      is_bot: 0,
      touch_count: 1,
      version_count: 0,
    });

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo: revert to 1.0", undefined, "Alice <1+alice@users.noreply.github.com>");
    expect(crawlSince(db, tap.source, T0 + 900002).events).toBe(0);
    expect(rows()).toContainEqual({
      display_name: "Alice",
      github_login: "alice",
      is_bot: 0,
      touch_count: 2,
      version_count: 2,
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM contributor_seeds").get()).toEqual({
      count: 0,
    });

    buildPackageContributors(db, tap.source);
    expect(
      db.prepare("SELECT seeded_at_sha FROM contributor_seeds WHERE source = ?").get(tap.source.id),
    ).toEqual({ seeded_at_sha: headSha(tap.dir) });
    db.close();
  });
});

describe("reconcileRemovals (full-crawl path)", () => {
  it("flags packages absent at HEAD and reinstates re-added ones", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.write("Formula/b/bar.rb", formula("bar", "2.0"));
    tap.commit("add foo and bar");
    tap.git("rm", "-q", "Formula/f/foo.rb");
    const rm = tap.commit("foo: delete");

    await buildCommitIndex(db, tap.source, ["foo", "bar"]);
    expect(reconcileRemovals(db, tap.source)).toBe(1);

    const foo = db
      .prepare("SELECT removed_at, removed_commit FROM packages WHERE name = 'foo'")
      .get() as Record<string, unknown>;
    expect(foo).toEqual({ removed_at: rm.at, removed_commit: rm.sha });
    const bar = db.prepare("SELECT removed_at FROM packages WHERE name = 'bar'").get() as {
      removed_at: number | null;
    };
    expect(bar.removed_at).toBeNull();

    // Re-add foo: the next reconcile clears the flag.
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1 (restored)");
    expect(reconcileRemovals(db, tap.source)).toBe(0);
    const restored = db
      .prepare("SELECT removed_at, removed_commit FROM packages WHERE name = 'foo'")
      .get() as Record<string, unknown>;
    expect(restored).toEqual({ removed_at: null, removed_commit: null });
    db.close();
  });

  it("records the child removal commit when package touches share a second", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.commit("foo 1.0");
    const tied = T0 + 5000;
    tap.write("Formula/f/foo.rb", formula("foo", "1.1"));
    tap.commit("foo 1.1", tied);
    tap.git("rm", "-q", "Formula/f/foo.rb");
    const removal = tap.commit("foo: delete", tied);

    await buildCommitIndex(db, tap.source, ["foo"]);
    expect(reconcileRemovals(db, tap.source)).toBe(1);
    expect(
      db.prepare("SELECT removed_at, removed_commit FROM packages WHERE name = 'foo'").get(),
    ).toEqual({ removed_at: tied, removed_commit: removal.sha });
    db.close();
  });

  it("persists root rename and migration metadata for absent packages", async () => {
    const tap = new TapRepo();
    const db = openDb(":memory:");

    tap.write("Formula/f/foo.rb", formula("foo", "1.0"));
    tap.write("Formula/o/oldapp.rb", formula("oldapp", "2.0"));
    tap.commit("add old packages");
    tap.write("Formula/b/bar.rb", formula("bar", "1.1"));
    tap.git("rm", "-q", "Formula/f/foo.rb");
    tap.git("rm", "-q", "Formula/o/oldapp.rb");
    const metadata = {
      formula_renames: { foo: "bar" },
      tap_migrations: { oldapp: "homebrew/cask/oldapp" },
    };
    tap.write("formula_renames.json", JSON.stringify(metadata.formula_renames));
    tap.write("tap_migrations.json", JSON.stringify(metadata.tap_migrations));
    tap.commit("rename foo and migrate oldapp");

    await buildCommitIndex(db, tap.source, ["foo", "oldapp", "bar"]);
    expect(reconcileRemovals(db, tap.source)).toBe(2);

    const rows = db
      .prepare(
        "SELECT name, renamed_to, migrated_to FROM packages WHERE name IN ('foo', 'oldapp', 'bar') ORDER BY name",
      )
      .all() as Record<string, unknown>[];
    expect(rows).toEqual([
      { name: "bar", renamed_to: null, migrated_to: null },
      { name: "foo", renamed_to: "bar", migrated_to: null },
      { name: "oldapp", renamed_to: null, migrated_to: "homebrew/cask/oldapp" },
    ]);

    tap.write("Formula/f/foo.rb", formula("foo", "1.2"));
    tap.write("Formula/o/oldapp.rb", formula("oldapp", "2.1"));
    tap.commit("restore old packages");
    expect(reconcileRemovals(db, tap.source)).toBe(0);

    const restored = db
      .prepare(
        "SELECT name, removed_at, removed_commit, renamed_to, migrated_to FROM packages WHERE name IN ('foo', 'oldapp') ORDER BY name",
      )
      .all() as Record<string, unknown>[];
    expect(restored).toEqual([
      { name: "foo", removed_at: null, removed_commit: null, renamed_to: null, migrated_to: null },
      {
        name: "oldapp",
        removed_at: null,
        removed_commit: null,
        renamed_to: null,
        migrated_to: null,
      },
    ]);
    db.close();
  });

  describe("with rename and migration entries the tap has since pruned", () => {
    type Targets = Record<string, string>;
    const maps = (tap: TapRepo, renames: Targets, migrations: Targets = {}) => {
      tap.write("formula_renames.json", JSON.stringify(renames));
      tap.write("tap_migrations.json", JSON.stringify(migrations));
    };
    const add = (tap: TapRepo, ...names: string[]) => {
      for (const name of names) tap.write(`Formula/${name[0]}/${name}.rb`, formula(name, "1.0"));
    };
    const remove = (tap: TapRepo, ...names: string[]) => {
      for (const name of names) tap.git("rm", "-q", `Formula/${name[0]}/${name}.rb`);
    };
    const targets = async (tap: TapRepo, names: string[]) => {
      const db = openDb(":memory:");
      await buildCommitIndex(db, tap.source, names);
      reconcileRemovals(db, tap.source);
      const rows = db.prepare("SELECT name, renamed_to, migrated_to FROM packages").all() as {
        name: string;
        renamed_to: string | null;
        migrated_to: string | null;
      }[];
      db.close();
      return Object.fromEntries(rows.map((r) => [r.name, r.renamed_to ?? r.migrated_to]));
    };

    it("keeps the target, including one that has itself been removed", async () => {
      const tap = new TapRepo();
      add(tap, "live", "old", "themes", "moved");
      tap.commit("add packages");
      remove(tap, "old", "themes", "moved");
      add(tap, "extra");
      maps(tap, { old: "live", themes: "extra" }, { moved: "homebrew/cask" });
      tap.commit("rename and migrate");
      remove(tap, "extra");
      maps(tap, {});
      tap.commit("extra: delete, prune old entries");

      expect(await targets(tap, ["live", "old", "themes", "moved", "extra"])).toEqual({
        live: null,
        old: "live",
        themes: "extra",
        moved: "homebrew/cask",
        extra: null,
      });
    });

    it("uses the corrected target and lets a listed entry win", async () => {
      const tap = new TapRepo();
      add(tap, "right", "wrong", "old", "both");
      tap.commit("add packages");
      remove(tap, "old", "both");
      maps(tap, { old: "wrong", both: "right" });
      tap.commit("rename with the wrong target");
      maps(tap, { old: "right", both: "right" });
      tap.commit("correct the target");
      maps(tap, {}, { both: "homebrew/cask" });
      tap.commit("prune renames and migrate both");

      expect(await targets(tap, ["right", "wrong", "old", "both"])).toEqual({
        right: null,
        wrong: null,
        old: "right",
        both: "homebrew/cask",
      });
    });

    it("follows a chain to the newest name and stops at a cycle", async () => {
      const tap = new TapRepo();
      add(tap, "a", "b", "c", "x", "y");
      tap.commit("add packages");
      remove(tap, "a", "x");
      maps(tap, { a: "b", x: "y" });
      tap.commit("rename a and x");
      remove(tap, "b", "y");
      maps(tap, { b: "c", y: "x" });
      tap.commit("prune a and x, rename b and y");
      maps(tap, {});
      tap.commit("prune the rest");

      expect(await targets(tap, ["a", "b", "c", "x", "y"])).toEqual({
        a: "c",
        b: "c",
        c: null,
        x: "y",
        y: "x",
      });
    });

    it("ignores an entry dropped before the package's final removal", async () => {
      const tap = new TapRepo();
      add(tap, "helm", "reused");
      tap.commit("add packages");
      remove(tap, "reused");
      maps(tap, { reused: "helm" }, { reused: "homebrew/boneyard" });
      tap.commit("rename reused");
      add(tap, "reused");
      maps(tap, {});
      tap.commit("reused: new formula under the old name");
      expect(await targets(tap, ["helm", "reused"])).toEqual({ helm: null, reused: null });

      remove(tap, "reused");
      tap.commit("reused: delete");
      expect(await targets(tap, ["helm", "reused"])).toEqual({ helm: null, reused: null });
    });

    it("skips a target that never existed and a version that is not valid JSON", async () => {
      const tap = new TapRepo();
      add(tap, "live", "old", "typo");
      tap.commit("add packages");
      remove(tap, "old", "typo");
      maps(tap, { old: "live", typo: "never-existed" });
      tap.commit("rename both");
      tap.write("formula_renames.json", "{ conflict");
      tap.commit("break the map");
      maps(tap, {});
      tap.commit("repair and prune");

      expect(await targets(tap, ["live", "old", "typo"])).toEqual({
        live: null,
        old: "live",
        typo: null,
      });
    });
  });
});
