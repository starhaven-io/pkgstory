import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Read/write the D1 database by shelling `wrangler d1 execute`. The same code drives
// `--local` (the dev D1 under site/.cloudflare/state) and `--remote` (the deployed D1
// in CI), so the incremental crawl is verifiable locally and unchanged in production.

export type D1Mode = "local" | "remote";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "../../site");
const DB_NAME = "pkgstory";
const WRANGLER = resolve(SITE, "node_modules/.bin/wrangler");

// `astro dev` reads local bindings from the Cloudflare Vite plugin's state directory,
// not Wrangler's default .wrangler/state.
function modeArgs(mode: D1Mode): string[] {
  return mode === "local" ? ["--local", "--persist-to=.cloudflare/state"] : ["--remote"];
}

function run(args: string[]): string {
  // Use only the lockfile-installed CLI; a missing site install must fail closed.
  return execFileSync(WRANGLER, ["d1", "execute", DB_NAME, ...args], {
    cwd: SITE,
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false" },
    maxBuffer: 1024 * 1024 * 128,
  });
}

export function sqlLit(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new RangeError(`unsafe integer in SQL literal: ${v}`);
    return String(v);
  }
  // Strip C0 controls (keeping \n and \t): a NUL in an attacker-supplied commit
  // subject would truncate the generated SQL file. Doubling quotes is the rest.
  return `'${String(v)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "")
    .replace(/'/g, "''")}'`;
}

function d1Exec(mode: D1Mode, sql: string): Array<{ results: Record<string, unknown>[] }> {
  const out = run([...modeArgs(mode), "--json", "--command", sql]);
  // Tolerate leading banner lines, anchored to line start so a "▲ [WARNING] …"
  // banner's own bracket can't fool it — the JSON array opens at column 0.
  const start = out.search(/^\[/m);
  // Throw rather than read as an empty result set: callers like the
  // contributor_seeds probe treat [] as a real answer ("not seeded").
  if (start === -1) {
    throw new Error(
      `wrangler d1 execute produced no JSON array (has its output format changed?): ${JSON.stringify(out.slice(0, 400))}`,
    );
  }
  const parsed: unknown = JSON.parse(out.slice(start));
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.some(
      (entry) =>
        entry === null ||
        typeof entry !== "object" ||
        entry.success !== true ||
        !Array.isArray(entry.results) ||
        entry.results.some(
          (row: unknown) => row === null || typeof row !== "object" || Array.isArray(row),
        ),
    )
  ) {
    throw new Error("wrangler d1 execute returned an unsuccessful or malformed result set");
  }
  return parsed as Array<{ results: Record<string, unknown>[] }>;
}

export function d1Select(mode: D1Mode, sql: string): Record<string, unknown>[] {
  const parsed = d1Exec(mode, sql);
  const first = parsed[0];
  if (parsed.length !== 1 || first === undefined) {
    throw new Error(`wrangler d1 execute returned ${parsed.length} result sets for one statement`);
  }
  return first.results;
}

/**
 * Run several SELECT statements in one wrangler invocation (one process spawn
 * instead of one per statement) and return each statement's rows, in order.
 */
export function d1SelectMany(mode: D1Mode, sqls: string[]): Record<string, unknown>[][] {
  if (sqls.length === 0) return [];
  const parsed = d1Exec(mode, sqls.join(";\n"));
  if (parsed.length !== sqls.length) {
    throw new Error(
      `wrangler d1 execute returned ${parsed.length} result sets for ${sqls.length} statements`,
    );
  }
  return parsed.map((entry) => entry.results);
}

// Write content to a freshly-created private temp dir (mkdtemp → unique, mode 0700),
// hand the path to fn, then remove it. Avoids predictable temp-file names in the
// shared world-writable tmpdir (CodeQL js/insecure-temporary-file / CWE-377).
function withTempFile(name: string, content: string, fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pkgstory-"));
  try {
    const file = join(dir, name);
    writeFileSync(file, content);
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function d1Apply(mode: D1Mode, sql: string): void {
  withTempFile("delta.sql", sql, (file) => run([...modeArgs(mode), "--yes", "--file", file]));
}

/**
 * Bring an already-seeded D1 database up to the current read-model schema.
 * Callers run this once per process before crawling into or reading D1 —
 * the per-call ensure probes cost one wrangler spawn (~1-2s) each.
 */
export function ensureD1Schema(mode: D1Mode): void {
  ensureD1PackageColumns(mode);
  ensureD1VersionChanges(mode);
  ensureD1BottleSchema(mode);
  ensureD1ContributorTables(mode);
}

/** Add the non-deduped transition stream used by RSS and recent updates. */
export function ensureD1VersionChanges(mode: D1Mode): void {
  const tables = new Set(
    d1Select(
      mode,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'version_changes'",
    ).map((row) => String(row.name)),
  );
  if (!tables.has("version_changes")) {
    d1Apply(
      mode,
      `CREATE TABLE version_changes (
  package_id INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  version TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  changed_at INTEGER NOT NULL,
  history_order INTEGER NOT NULL DEFAULT 0,
  subject TEXT,
  PRIMARY KEY (package_id, commit_sha)
);
CREATE INDEX idx_changes_pkg_time ON version_changes (package_id, changed_at DESC);
CREATE INDEX idx_changes_time ON version_changes (changed_at DESC);
CREATE INDEX idx_changes_pkg_order ON version_changes (package_id, history_order DESC);
INSERT OR IGNORE INTO version_changes
  (package_id, commit_sha, version, revision, changed_at, history_order, subject)
SELECT package_id, commit_sha, version, revision, introduced_at, id, subject
  FROM version_events
 WHERE commit_sha IS NOT NULL
 ORDER BY id ASC;
`,
    );
    return;
  }

  const columns = new Set(
    d1Select(mode, "PRAGMA table_info(version_changes)").map((row) => String(row.name)),
  );
  const stmts: string[] = [];
  const addedVersion = !columns.has("version");
  const addedRevision = !columns.has("revision");
  const addedChangedAt = !columns.has("changed_at");
  const addedHistoryOrder = !columns.has("history_order");
  const addedSubject = !columns.has("subject");
  if (addedVersion) stmts.push("ALTER TABLE version_changes ADD COLUMN version TEXT;");
  if (addedRevision)
    stmts.push("ALTER TABLE version_changes ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;");
  if (addedChangedAt) stmts.push("ALTER TABLE version_changes ADD COLUMN changed_at INTEGER;");
  if (addedHistoryOrder)
    stmts.push("ALTER TABLE version_changes ADD COLUMN history_order INTEGER NOT NULL DEFAULT 0;");
  if (addedSubject) stmts.push("ALTER TABLE version_changes ADD COLUMN subject TEXT;");

  const recovered: string[] = [];
  if (addedVersion)
    recovered.push(
      "version = (SELECT ve.version FROM version_events ve WHERE ve.package_id = version_changes.package_id AND ve.commit_sha = version_changes.commit_sha)",
    );
  if (addedRevision)
    recovered.push(
      "revision = (SELECT ve.revision FROM version_events ve WHERE ve.package_id = version_changes.package_id AND ve.commit_sha = version_changes.commit_sha)",
    );
  if (addedChangedAt)
    recovered.push(
      "changed_at = (SELECT ve.introduced_at FROM version_events ve WHERE ve.package_id = version_changes.package_id AND ve.commit_sha = version_changes.commit_sha)",
    );
  if (addedSubject)
    recovered.push(
      "subject = (SELECT ve.subject FROM version_events ve WHERE ve.package_id = version_changes.package_id AND ve.commit_sha = version_changes.commit_sha)",
    );
  if (recovered.length > 0) {
    stmts.push(
      `UPDATE version_changes SET ${recovered.join(", ")} WHERE EXISTS (SELECT 1 FROM version_events ve WHERE ve.package_id = version_changes.package_id AND ve.commit_sha = version_changes.commit_sha);`,
    );
  }
  if (addedHistoryOrder) stmts.push("UPDATE version_changes SET history_order = rowid;");
  if (addedVersion || addedRevision || addedChangedAt) {
    // A deduped version_events row can recover canonical introductions but not
    // historical reverts. Drop only unrecoverable legacy shells; a reseed restores
    // their complete transition history.
    stmts.push(
      "DELETE FROM version_changes WHERE version IS NULL OR changed_at IS NULL OR NOT EXISTS (SELECT 1 FROM version_events ve WHERE ve.package_id = version_changes.package_id AND ve.commit_sha = version_changes.commit_sha);",
    );
  }
  if (stmts.length === 0) return;
  stmts.push(
    `INSERT OR IGNORE INTO version_changes
  (package_id, commit_sha, version, revision, changed_at, history_order, subject)
SELECT package_id, commit_sha, version, revision, introduced_at, id, subject
  FROM version_events
 WHERE commit_sha IS NOT NULL
 ORDER BY id ASC;`,
    "CREATE INDEX IF NOT EXISTS idx_changes_pkg_time ON version_changes (package_id, changed_at DESC);",
    "CREATE INDEX IF NOT EXISTS idx_changes_time ON version_changes (changed_at DESC);",
    "CREATE INDEX IF NOT EXISTS idx_changes_pkg_order ON version_changes (package_id, history_order DESC);",
  );
  d1Apply(mode, `${stmts.join("\n")}\n`);
}

export function ensureD1PackageColumns(mode: D1Mode): void {
  const existing = new Set(
    d1Select(mode, "PRAGMA table_info(packages)").map((row) => String(row.name)),
  );
  const stmts: string[] = [];
  if (!existing.has("renamed_to")) stmts.push("ALTER TABLE packages ADD COLUMN renamed_to TEXT;");
  if (!existing.has("migrated_to")) stmts.push("ALTER TABLE packages ADD COLUMN migrated_to TEXT;");
  if (!existing.has("latest_bottled"))
    stmts.push("ALTER TABLE packages ADD COLUMN latest_bottled INTEGER;");
  if (!existing.has("bottle_event_count"))
    stmts.push("ALTER TABLE packages ADD COLUMN bottle_event_count INTEGER NOT NULL DEFAULT 0;");
  if (!existing.has("latest_bottle_tags"))
    stmts.push("ALTER TABLE packages ADD COLUMN latest_bottle_tags TEXT;");
  if (!existing.has("bottle_interval_count"))
    stmts.push("ALTER TABLE packages ADD COLUMN bottle_interval_count INTEGER NOT NULL DEFAULT 0;");
  if (stmts.length) d1Apply(mode, `${stmts.join("\n")}\n`);
}

/** Add bottle transition and per-platform interval tables to an existing D1 database. */
export function ensureD1BottleSchema(mode: D1Mode): void {
  const tables = new Set(
    d1Select(
      mode,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('bottle_events', 'bottle_intervals')",
    ).map((row) => String(row.name)),
  );
  if (!tables.has("bottle_events") || !tables.has("bottle_intervals")) {
    d1Apply(
      mode,
      `CREATE TABLE IF NOT EXISTS bottle_events (
  id INTEGER PRIMARY KEY,
  package_id INTEGER NOT NULL,
  bottled INTEGER NOT NULL,
  version TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  changed_at INTEGER NOT NULL,
  commit_sha TEXT,
  subject TEXT,
  UNIQUE (package_id, commit_sha)
);
CREATE INDEX IF NOT EXISTS idx_bottle_events_pkg_time
  ON bottle_events (package_id, changed_at DESC);
CREATE TABLE IF NOT EXISTS bottle_intervals (
  id INTEGER PRIMARY KEY,
  package_id INTEGER NOT NULL,
  tag TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  started_commit TEXT NOT NULL,
  started_subject TEXT,
  started_version TEXT,
  started_revision INTEGER NOT NULL DEFAULT 0,
  ended_at INTEGER,
  ended_commit TEXT,
  ended_subject TEXT,
  ended_version TEXT,
  ended_revision INTEGER,
  UNIQUE (package_id, tag, started_commit)
);
CREATE INDEX IF NOT EXISTS idx_bottle_intervals_pkg_time
  ON bottle_intervals (package_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_bottle_intervals_open
  ON bottle_intervals (package_id, tag) WHERE ended_at IS NULL;
`,
    );
    if (!tables.has("bottle_intervals")) return;
  }

  const columns = new Set(
    d1Select(mode, "PRAGMA table_info(bottle_intervals)").map((row) => String(row.name)),
  );
  const stmts: string[] = [];
  if (!columns.has("started_version"))
    stmts.push("ALTER TABLE bottle_intervals ADD COLUMN started_version TEXT;");
  if (!columns.has("started_revision"))
    stmts.push(
      "ALTER TABLE bottle_intervals ADD COLUMN started_revision INTEGER NOT NULL DEFAULT 0;",
    );
  if (!columns.has("ended_version"))
    stmts.push("ALTER TABLE bottle_intervals ADD COLUMN ended_version TEXT;");
  if (!columns.has("ended_revision"))
    stmts.push("ALTER TABLE bottle_intervals ADD COLUMN ended_revision INTEGER;");
  if (stmts.length) d1Apply(mode, `${stmts.join("\n")}\n`);
}

/** Add the contributor read model to an already-seeded D1 database. */
export function ensureD1ContributorTables(mode: D1Mode): void {
  const tables = new Set(
    d1Select(
      mode,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('contributors', 'package_contribution_slices', 'contributor_seeds')",
    ).map((row) => String(row.name)),
  );
  if (
    tables.has("contributors") &&
    tables.has("package_contribution_slices") &&
    tables.has("contributor_seeds")
  )
    return;

  d1Apply(
    mode,
    `CREATE TABLE IF NOT EXISTS contributors (
  contributor_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  github_login TEXT,
  is_bot INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS package_contribution_slices (
  package_id INTEGER NOT NULL,
  contributor_key TEXT NOT NULL,
  window_start_sha TEXT NOT NULL,
  window_end_sha TEXT NOT NULL,
  touch_count INTEGER NOT NULL,
  version_count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (package_id, contributor_key, window_start_sha)
);
CREATE TABLE IF NOT EXISTS contributor_seeds (
  source TEXT PRIMARY KEY,
  seeded_at_sha TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contribution_slices_package
  ON package_contribution_slices (package_id);
`,
  );
}

/**
 * Read a site-cache KV value. Missing keys (and any other wrangler failure)
 * warn and read as null — every caller treats null as "rebuild from D1", so
 * failing open here can only cost work, never serve stale data.
 */
export function kvGet(mode: D1Mode, key: string): string | null {
  try {
    return execFileSync(
      WRANGLER,
      ["kv", "key", "get", key, "--binding", "CACHE", ...modeArgs(mode), "--text"],
      {
        cwd: SITE,
        encoding: "utf8",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false" },
        maxBuffer: 1024 * 1024 * 32,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `CACHE key ${JSON.stringify(key)} could not be read; rebuilding from D1: ${detail}`,
    );
    return null;
  }
}

/**
 * Write a value to the site-cache KV namespace (binding CACHE in wrangler.jsonc).
 * Values can be large (the ~1 MB search index), so they go via a temp file.
 */
export function kvPut(mode: D1Mode, key: string, value: string): void {
  withTempFile(`${key}.json`, value, (file) =>
    execFileSync(
      WRANGLER,
      ["kv", "key", "put", key, "--binding", "CACHE", ...modeArgs(mode), "--path", file],
      {
        cwd: SITE,
        encoding: "utf8",
        maxBuffer: 1024 * 1024 * 8,
        env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false" },
      },
    ),
  );
}
