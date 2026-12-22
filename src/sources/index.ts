import { headFile, repoExists, repoRoot, rootFileHistory } from "../git.ts";
import { CASK_HISTORY_PARENTS, CORE_HISTORY_PARENTS, type HistoryParents } from "./history.ts";

export type SourceId = "homebrew-formula" | "homebrew-cask";
export type PackageKind = "formula" | "cask";

export interface PackageReplacement {
  renamedTo: string | null;
  migratedTo: string | null;
}

/** A target the tap no longer lists, and when its entry was dropped. */
export interface RetiredTarget {
  target: string;
  until: number;
}

export interface RetiredTargets {
  renames: Map<string, RetiredTarget>;
  migrations: Map<string, RetiredTarget>;
}

export interface Source {
  id: SourceId;
  label: string;
  tap: string;
  dir: string;
  kind: PackageKind;
  repoDir: string;
  /** Reviewed pull merges whose second parent is the published upstream history. */
  historyParents?: HistoryParents;
  /**
   * Current sharded path plus bounded historical shard layouts and the
   * pre-sharding flat path, so a curated crawl sees the whole in-repo history.
   */
  pathsFor(name: string): string[];
  /** Package name for a touched path, keyed on basename so relocations don't matter. */
  packageOf(path: string): string | null;
  /** Current root-level rename/migration metadata, keyed by old package name. */
  packageReplacements(ref?: string): Map<string, PackageReplacement>;
  /** Last target of each entry that an earlier version of that metadata listed. */
  retiredTargets(ref?: string): RetiredTargets;
}

interface SourceDef {
  id: SourceId;
  label: string;
  tap: string;
  dir: string;
  kind: PackageKind;
  historyParents?: HistoryParents;
}

const DEFS: SourceDef[] = [
  {
    id: "homebrew-formula",
    label: "Homebrew formula",
    tap: "homebrew/core",
    dir: "Formula",
    kind: "formula",
    historyParents: CORE_HISTORY_PARENTS,
  },
  {
    id: "homebrew-cask",
    label: "Homebrew cask",
    tap: "homebrew/cask",
    dir: "Casks",
    kind: "cask",
    historyParents: CASK_HISTORY_PARENTS,
  },
];

export const SOURCE_IDS: readonly SourceId[] = DEFS.map((source) => source.id);

// Observed tap layouts: core shards lib* into Formula/lib/, cask shards fonts two
// deep (Casks/font/font-a/font-abc.rb); everything else by first character.
function shardOf(kind: PackageKind, name: string): string {
  if (kind === "formula" && name.startsWith("lib")) return "lib";
  if (kind === "cask" && name.startsWith("font-")) return `font/font-${name[5] ?? "_"}`;
  return name[0]?.toLowerCase() ?? "_";
}

function shardsFor(kind: PackageKind, name: string): string[] {
  // lib formulae and font casks moved from their original first-character shard
  // into dedicated shard trees. Both paths are part of their version history.
  return [...new Set([shardOf(kind, name), name[0]?.toLowerCase() ?? "_"])];
}

const MIGRATIONS_FILE = "tap_migrations.json";

function renamesFile(kind: PackageKind): string {
  return kind === "formula" ? "formula_renames.json" : "cask_renames.json";
}

function parseTargets(raw: string | null): Map<string, string> {
  if (raw === null) return new Map();

  const parsed = JSON.parse(raw) as unknown;
  const out = new Map<string, string>();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const [from, to] of Object.entries(parsed)) {
    if (from && typeof to === "string" && to) out.set(from, to);
  }
  return out;
}

function loadPackageReplacements(
  repoDir: string,
  kind: PackageKind,
  ref: string,
): Map<string, PackageReplacement> {
  const out = new Map<string, PackageReplacement>();

  for (const [from, to] of parseTargets(headFile(repoDir, renamesFile(kind), ref))) {
    out.set(from, { renamedTo: to, migratedTo: null });
  }
  for (const [from, to] of parseTargets(headFile(repoDir, MIGRATIONS_FILE, ref))) {
    const replacement = out.get(from) ?? { renamedTo: null, migratedTo: null };
    replacement.migratedTo = to;
    out.set(from, replacement);
  }
  return out;
}

function loadRetiredTargets(repoDir: string, kind: PackageKind, ref: string): RetiredTargets {
  const history = rootFileHistory(repoDir, [renamesFile(kind), MIGRATIONS_FILE], ref);
  const retiredFrom = (file: string): Map<string, RetiredTarget> => {
    const retired = new Map<string, RetiredTarget>();
    let listed = new Map<string, string>();
    for (const { path, content, committedAt } of history) {
      if (path !== file) continue;
      let next: Map<string, string>;
      try {
        next = parseTargets(content);
      } catch {
        // An unparsable version is permanent in history, so it must not fail every full crawl.
        continue;
      }
      for (const [name, target] of listed) {
        if (!next.has(name)) retired.set(name, { target, until: committedAt });
      }
      for (const name of next.keys()) retired.delete(name);
      listed = next;
    }
    return retired;
  };
  return { renames: retiredFrom(renamesFile(kind)), migrations: retiredFrom(MIGRATIONS_FILE) };
}

/** Exported for tests, which point a real Source at a fixture repo. */
export function makeSource(def: SourceDef, repoDir: string): Source {
  const dir = def.dir;
  const validName = /^[a-z0-9][a-z0-9@+_.-]*$/i;
  return {
    ...def,
    repoDir,
    pathsFor(name: string): string[] {
      if (!validName.test(name)) throw new Error(`invalid package name: ${JSON.stringify(name)}`);
      const paths = [
        ...shardsFor(def.kind, name).map((shard) => `${dir}/${shard}/${name}.rb`),
        `${dir}/${name}.rb`,
      ];
      // A handful of casks moved through a noncanonical one-character shard
      // during renames. Keep the glob bounded to exactly one path component.
      if (def.kind === "cask") paths.push(`:(glob)${dir}/?/${name}.rb`);
      if (def.kind === "formula") {
        paths.push(
          ...shardsFor(def.kind, name).map((shard) => `Library/${dir}/${shard}/${name}.rb`),
          `Library/${dir}/${name}.rb`,
        );
      }
      return paths;
    },
    packageOf(path: string): string | null {
      const parts = path.split("/");
      const relative =
        def.kind === "formula" && parts[0] === "Library" && parts[1] === dir
          ? parts.slice(2)
          : parts[0] === dir
            ? parts.slice(1)
            : null;
      const file = relative?.at(-1);
      if (!relative || !file?.endsWith(".rb")) return null;
      const name = file.slice(0, -3);
      if (!validName.test(name)) return null;

      if (def.kind === "cask" && relative.length === 2 && /^[a-z0-9]$/i.test(relative[0] ?? "")) {
        return name;
      }

      const prefix = path.startsWith(`Library/${dir}/`) ? `Library/${dir}` : dir;
      const supported = [
        `${prefix}/${name}.rb`,
        ...shardsFor(def.kind, name).map((shard) => `${prefix}/${shard}/${name}.rb`),
      ];
      return supported.includes(path) ? name : null;
    },
    packageReplacements(ref = "HEAD"): Map<string, PackageReplacement> {
      return loadPackageReplacements(repoDir, def.kind, ref);
    },
    retiredTargets(ref = "HEAD"): RetiredTargets {
      return loadRetiredTargets(repoDir, def.kind, ref);
    },
  };
}

/** Sources whose tap is cloned locally (others are skipped). */
export function resolveSources(): Source[] {
  const out: Source[] = [];
  for (const def of DEFS) {
    let repoDir: string;
    try {
      repoDir = repoRoot(def.tap);
    } catch {
      continue;
    }
    if (repoDir && repoExists(repoDir)) out.push(makeSource(def, repoDir));
  }
  return out;
}
