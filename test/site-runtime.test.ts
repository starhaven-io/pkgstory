import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import workerConfig from "../site/cloudflare.config.ts";
import { catalogJson, home, sitemapXml } from "../site/src/lib/cache.ts";
import {
  bottleHistory,
  bottleIntervals,
  changeDates,
  changes,
  contributors,
  type D1,
  type D1PreparedStatement,
  getDb,
  lastChecked,
  lastCheckedBySource,
  packageMeta,
  sourceCrawl,
  timeline,
} from "../site/src/lib/d1.ts";
import { GET as badgeGet } from "../site/src/pages/[source]/[name]/badge.json.ts";
import { GET as packageGet } from "../site/src/pages/[source]/[name]/index.json.ts";
import { GET as rssGet } from "../site/src/pages/[source]/[name]/rss.xml.ts";
import { GET as healthGet } from "../site/src/pages/health.json.ts";
import { GET as sitemapGet, HEAD as sitemapHead } from "../site/src/pages/sitemap.xml.ts";
import { env, resetCloudflareEnv } from "./helpers/cloudflare-workers.ts";

interface QueryCall {
  sql: string;
  values: unknown[];
}

interface QueryResult {
  all?: unknown[];
  first?: unknown;
  error?: Error;
}

function fakeDb(resultFor: (sql: string) => QueryResult): { db: D1; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const db: D1 = {
    prepare(sql: string): D1PreparedStatement {
      const call = { sql, values: [] as unknown[] };
      calls.push(call);
      const statement: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          call.values = values;
          return statement;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const result = resultFor(sql);
          if (result.error) throw result.error;
          return { results: (result.all ?? []) as T[] };
        },
        async first<T>(): Promise<T | null> {
          const result = resultFor(sql);
          if (result.error) throw result.error;
          return (result.first ?? null) as T | null;
        },
      };
      return statement;
    },
  };
  return { db, calls };
}

beforeEach(resetCloudflareEnv);
afterEach(resetCloudflareEnv);

describe("site D1 helpers", () => {
  it("reads timelines through bound, paginated package queries", async () => {
    const events = [
      {
        version: "2.0",
        revision: 1,
        introducedAt: 1_700_000_000,
        commitSha: "a".repeat(40),
        subject: "foo 2.0",
      },
    ];
    const { db, calls } = fakeDb(() => ({ all: events }));
    env.DB = db;

    expect(getDb()).toBe(db);
    await expect(timeline(db, "homebrew-formula", "foo", 25, 50)).resolves.toEqual(events);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("ORDER BY ve.introduced_at DESC, ve.id DESC");
    expect(calls[0]?.values).toEqual(["homebrew-formula", "foo", 25, 50]);
  });

  it("reads non-deduped changes and complete cadence dates", async () => {
    const events = [
      {
        version: "1.0",
        revision: 0,
        introducedAt: 300,
        commitSha: "c".repeat(40),
        subject: "foo: revert to 1.0",
      },
    ];
    const { db, calls } = fakeDb((sql) =>
      sql.includes("SELECT vc.changed_at AS at")
        ? { all: [{ at: "100" }, { at: 300 }] }
        : { all: events },
    );
    await expect(changes(db, "homebrew-formula", "foo", 25)).resolves.toEqual(events);
    await expect(changeDates(db, "homebrew-formula", "foo")).resolves.toEqual([100, 300]);
    expect(calls[0]?.sql).toContain("FROM version_changes");
    expect(calls[0]?.sql).toContain("ORDER BY vc.history_order DESC");
    expect(calls[0]?.values).toEqual(["homebrew-formula", "foo", 25]);
    expect(calls[1]?.sql).toContain("ORDER BY vc.changed_at ASC, vc.history_order ASC");
  });

  it("falls back to deduped events during a version-changes migration", async () => {
    const fallback = fakeDb((sql) => {
      if (sql.includes("version_changes"))
        return { error: new Error("no such table: version_changes") };
      return { all: [] };
    });
    await expect(changes(fallback.db, "homebrew-formula", "foo")).resolves.toEqual([]);
    await expect(changeDates(fallback.db, "homebrew-formula", "foo")).resolves.toEqual([]);
  });

  it("uses row insertion order while history-order migration is pending", async () => {
    const fallback = fakeDb((sql) => {
      if (sql.includes("vc.history_order")) {
        return { error: new Error("D1_ERROR: no such column: vc.history_order") };
      }
      return { all: [] };
    });

    await expect(changes(fallback.db, "homebrew-formula", "foo")).resolves.toEqual([]);
    await expect(changeDates(fallback.db, "homebrew-formula", "foo")).resolves.toEqual([]);
    expect(fallback.calls.some((call) => call.sql.includes("vc.rowid DESC"))).toBe(true);
    expect(fallback.calls.some((call) => call.sql.includes("vc.rowid ASC"))).toBe(true);
  });

  it("reads bottle gains and losses through the package index", async () => {
    const rows = [
      {
        bottled: 0,
        version: "2.0",
        revision: 0,
        changedAt: 1_700_000_000,
        commitSha: "b".repeat(40),
        subject: "foo 2.0",
      },
    ];
    const { db, calls } = fakeDb(() => ({ all: rows }));
    await expect(bottleHistory(db, "homebrew-formula", "foo", 20, 40)).resolves.toEqual([
      { ...rows[0], bottled: false },
    ]);
    expect(calls[0]?.sql).toContain("ORDER BY be.changed_at DESC, be.id DESC");
    expect(calls[0]?.values).toEqual(["homebrew-formula", "foo", 20, 40]);

    const migrating = fakeDb(() => ({
      error: new Error("D1_ERROR: no such table: bottle_events"),
    }));
    await expect(bottleHistory(migrating.db, "homebrew-formula", "foo")).resolves.toEqual([]);
  });

  it("reads per-platform bottle intervals through the package index", async () => {
    const intervals = [
      {
        tag: "sonoma",
        startedAt: 100,
        startedCommit: "a".repeat(40),
        startedSubject: "foo: bottle sonoma",
        startedVersion: "1.0",
        startedRevision: 0,
        endedAt: 200,
        endedCommit: "b".repeat(40),
        endedSubject: "foo: remove sonoma bottle",
        endedVersion: "1.1",
        endedRevision: 0,
      },
    ];
    const { db, calls } = fakeDb(() => ({ all: intervals }));
    await expect(bottleIntervals(db, "homebrew-formula", "foo")).resolves.toEqual(intervals);
    expect(calls[0]?.sql).toContain("ORDER BY bi.tag ASC, bi.started_at ASC, bi.id ASC");
    expect(calls[0]?.values).toEqual(["homebrew-formula", "foo"]);

    const oldColumns = fakeDb((sql) => {
      if (sql.includes("bi.started_version"))
        return { error: new Error("D1_ERROR: no such column: bi.started_version") };
      return {
        all: [
          {
            ...intervals[0],
            startedVersion: null,
            startedRevision: 0,
            endedVersion: null,
            endedRevision: null,
          },
        ],
      };
    });
    await expect(bottleIntervals(oldColumns.db, "homebrew-formula", "foo")).resolves.toEqual([
      {
        ...intervals[0],
        startedVersion: null,
        startedRevision: 0,
        endedVersion: null,
        endedRevision: null,
      },
    ]);
    expect(oldColumns.calls).toHaveLength(2);

    const migrating = fakeDb(() => ({
      error: new Error("D1_ERROR: no such table: bottle_intervals"),
    }));
    await expect(bottleIntervals(migrating.db, "homebrew-formula", "foo")).resolves.toEqual([]);
  });

  it("normalizes contributors and tolerates only the expected migration window", async () => {
    const contributorRow = {
      displayName: "maintainer@example.com",
      githubLogin: "maintainer",
      isBot: 0,
      touchCount: 3,
      versionCount: 2,
      firstAt: 1,
      lastAt: 2,
    };
    const { db, calls } = fakeDb(() => ({ all: [contributorRow] }));
    await expect(contributors(db, "homebrew-formula", "foo")).resolves.toEqual([
      { ...contributorRow, displayName: "maintainer", isBot: false },
    ]);
    expect(calls[0]?.values).toEqual(["homebrew-formula", "foo"]);

    const missing = fakeDb(() => ({
      error: new Error("D1_ERROR: no such table: package_contribution_slices"),
    })).db;
    await expect(contributors(missing, "homebrew-formula", "foo")).resolves.toEqual([]);

    const broken = fakeDb(() => ({ error: new Error("D1 unavailable") })).db;
    await expect(contributors(broken, "homebrew-formula", "foo")).rejects.toThrow("D1 unavailable");
  });

  it("reads package metadata and per-source crawl heartbeats", async () => {
    const meta = {
      latestVersion: "1.0",
      latestRevision: 0,
      latestAt: 100,
      latestBottled: 1,
      latestBottleTags: '["arm64_sonoma","sonoma"]',
      eventCount: 1,
      bottleEventCount: 2,
      bottleIntervalCount: 3,
      firstIntroducedAt: 100,
      removedAt: null,
      removedCommit: null,
      renamedTo: null,
      migratedTo: null,
      deprecateDate: null,
      deprecateReason: null,
      disableDate: null,
      disableReason: null,
    };
    const { db, calls } = fakeDb((sql) => {
      if (sql.includes("FROM packages WHERE")) return { first: meta };
      if (sql.includes("MAX(last_crawled_at)")) return { first: { at: 200 } };
      if (sql.includes("SELECT source, last_crawled_at")) {
        return {
          all: [
            { source: "homebrew-formula", at: "200" },
            { source: "homebrew-cask", at: 150 },
          ],
        };
      }
      return {};
    });

    await expect(packageMeta(db, "homebrew-formula", "foo")).resolves.toEqual({
      ...meta,
      latestBottled: true,
      latestBottleTags: ["arm64_sonoma", "sonoma"],
    });
    await expect(lastChecked(db)).resolves.toBe(200);
    await expect(lastCheckedBySource(db)).resolves.toEqual(
      new Map([
        ["homebrew-formula", 200],
        ["homebrew-cask", 150],
      ]),
    );
    expect(calls[0]?.values).toEqual(["homebrew-formula", "foo"]);

    const empty = fakeDb(() => ({})).db;
    await expect(packageMeta(empty, "homebrew-formula", "missing")).resolves.toBeNull();
    await expect(lastChecked(empty)).resolves.toBeNull();
  });

  it("keeps package metadata readable while bottle columns are migrating", async () => {
    const legacy = {
      latestVersion: "1.0",
      latestRevision: 0,
      latestAt: 100,
      latestBottled: null,
      latestBottleTags: null,
      eventCount: 1,
      bottleEventCount: 0,
      bottleIntervalCount: 0,
      firstIntroducedAt: 100,
      removedAt: null,
      removedCommit: null,
      renamedTo: null,
      migratedTo: null,
      deprecateDate: null,
      deprecateReason: null,
      disableDate: null,
      disableReason: null,
    };
    const { db, calls } = fakeDb((sql) =>
      sql.includes("latest_bottled")
        ? { error: new Error("D1_ERROR: no such column: latest_bottled") }
        : { first: legacy },
    );
    await expect(packageMeta(db, "homebrew-formula", "foo")).resolves.toEqual(legacy);
    expect(calls).toHaveLength(2);
  });
});

describe("cask version selection", () => {
  it.each([2, 3])(
    "publishes the cask policy on the JSON, badge and feed routes for model %s",
    async (model) => {
      const policy =
        "Cask versions follow the newest matching macOS branch, preferring Apple Silicon to Intel. Linux-only versions are included.";
      const event = {
        version: "5.2.1",
        revision: 0,
        introducedAt: 123,
        commitSha: "a".repeat(40),
        subject: "betterdisplay 5.2.1",
      };
      env.DB = fakeDb((sql) =>
        sql.includes("FROM crawl_state")
          ? { first: { history_model: model, last_crawled_at: 123 } }
          : { all: [event] },
      ).db;
      const context = {
        params: { source: "homebrew-cask", name: "betterdisplay" },
        url: new URL("https://pkgstory.dev/homebrew-cask/betterdisplay/index.json"),
      } as never;
      const payload = await (await packageGet(context)).json();
      const badge = await (await badgeGet(context)).json();
      const feed = await (await rssGet(context)).text();
      if (model === 3) expect(payload).toHaveProperty("versionSelection", policy);
      else expect(payload).not.toHaveProperty("versionSelection");
      expect(badge).toMatchObject({
        label: model === 3 ? "homebrew cask (macOS/Arm preferred)" : "homebrew cask",
      });
      expect(feed).toContain(
        `<description>Version updates for betterdisplay (cask).${model === 3 ? ` ${policy}` : ""}</description>`,
      );
    },
  );

  it.each([
    [undefined, false],
    [2, false],
    [3, true],
    [4, true],
  ] as const)(
    "labels cask history model %s according to its stored policy",
    async (model, labeled) => {
      const { db } = fakeDb(() => ({ first: { last_crawled_at: 123, history_model: model } }));
      await expect(sourceCrawl(db, "homebrew-cask")).resolves.toEqual({
        checkedAt: 123,
        versionSelection: labeled
          ? expect.stringContaining("preferring Apple Silicon to Intel")
          : null,
      });
      expect((await sourceCrawl(db, "homebrew-formula")).versionSelection).toBeNull();
    },
  );
});

describe("site KV helpers", () => {
  it("returns published payloads and safe empty defaults", async () => {
    const values = new Map([
      ["catalog", '[{"n":"foo"}]'],
      ["home", '{"formulae":1,"casks":0,"spotlight":[],"recent":[],"checkedAt":123}'],
      ["sitemap", "<urlset>cached</urlset>"],
    ]);
    env.CACHE = { get: async (key: string) => values.get(key) ?? null };

    await expect(catalogJson()).resolves.toBe('[{"n":"foo"}]');
    await expect(home()).resolves.toMatchObject({ formulae: 1, checkedAt: 123 });
    await expect(sitemapXml()).resolves.toBe("<urlset>cached</urlset>");

    values.clear();
    await expect(catalogJson()).resolves.toBe("[]");
    await expect(sitemapXml()).resolves.toContain("https://pkgstory.dev/");
    await expect(home()).resolves.toEqual({
      formulae: 0,
      casks: 0,
      spotlight: [],
      recent: [],
      checkedAt: null,
    });
  });

  it("serves the precomputed sitemap and keeps HEAD bodyless without a KV read", async () => {
    let reads = 0;
    env.CACHE = {
      get: async () => {
        reads += 1;
        return "<urlset>cached</urlset>";
      },
    };

    const head = await sitemapHead({} as never);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(reads).toBe(0);

    const get = await sitemapGet({} as never);
    expect(await get.text()).toBe("<urlset>cached</urlset>");
    expect(reads).toBe(1);
  });
});

describe("package RSS", () => {
  it("gives repeated versions distinct transition identities", async () => {
    const events = [
      {
        version: "1.0",
        revision: 0,
        introducedAt: 300,
        commitSha: "c".repeat(40),
        subject: "foo: revert to 1.0",
      },
      {
        version: "1.0",
        revision: 0,
        introducedAt: 100,
        commitSha: "a".repeat(40),
        subject: "foo 1.0",
      },
    ];
    env.DB = fakeDb(() => ({ all: events })).db;

    const response = await rssGet({
      params: { source: "homebrew-formula", name: "foo" },
      site: new URL("https://pkgstory.dev"),
    } as never);
    const xml = await response.text();

    expect(xml.match(/<item>/g)).toHaveLength(2);
    expect(xml).toContain(`urn:pkgstory:homebrew-formula:foo:${"c".repeat(40)}`);
    expect(xml).toContain(`urn:pkgstory:homebrew-formula:foo:${"a".repeat(40)}`);
    expect(xml).toContain(
      `<link>https://github.com/Homebrew/homebrew-core/commit/${"c".repeat(40)}</link>`,
    );
    expect(xml).toContain(
      `<link>https://github.com/Homebrew/homebrew-core/commit/${"a".repeat(40)}</link>`,
    );
  });
});

describe("site Worker bindings", () => {
  it("declares the D1 and KV bindings consumed by the runtime helpers", () => {
    expect(workerConfig.worker.env.DB.type).toBe("d1");
    expect(workerConfig.worker.env.CACHE.type).toBe("kv");
  });

  it("points the crawler's Wrangler calls at the Worker's D1 database and KV namespace", async () => {
    const wrangler = await readFile(new URL("../site/wrangler.jsonc", import.meta.url), "utf8");
    const ids = (key: string) =>
      [...wrangler.matchAll(new RegExp(`"${key}":\\s*"([^"]+)"`, "g"))].map((match) => match[1]);

    expect(ids("database_id")).toEqual([workerConfig.worker.env.DB.id]);
    expect(ids("id")).toEqual([workerConfig.worker.env.CACHE.id]);
  });

  it("is reachable only through its out-of-band custom domain", () => {
    expect(workerConfig.worker.workersDev).toBe(false);
    expect(workerConfig.worker.previewUrls).toBe(false);
    expect(Object.hasOwn(workerConfig.worker, "domains")).toBe(false);
  });
});

describe("edge cache contract", () => {
  it("enables the Workers Cache that applies each route's s-maxage", () => {
    expect(workerConfig.worker.cache).toEqual({ enabled: true });
  });

  it("never lets the edge cache a health probe", async () => {
    env.DB = fakeDb(() => ({ all: [] })).db;

    const response = await healthGet({} as never);
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("gives badge misses the same short shared cache as other misses", async () => {
    env.DB = fakeDb(() => ({ all: [], first: null })).db;

    const response = await badgeGet({
      params: { source: "homebrew-formula", name: "missing" },
    } as never);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=300");
  });
});
