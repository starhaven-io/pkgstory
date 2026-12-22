import type { DatabaseSync } from "node:sqlite";
import { presentPackages } from "../git.ts";
import type { PackageReplacement, RetiredTarget, Source } from "../sources/index.ts";

/**
 * Where an absent package went. Homebrew prunes old rename and migration entries, so a
 * name the tap no longer lists falls back to its last retired target. An entry dropped
 * before the final removal described an earlier absence: the package came back since.
 */
function replacementResolver(
  source: Source,
  ref: string,
  removedAt: ReadonlyMap<string, number | null>,
): (name: string) => PackageReplacement {
  const listed = source.packageReplacements(ref);
  const retired = source.retiredTargets(ref);
  const inForce = (targets: Map<string, RetiredTarget>, name: string): string | null => {
    const entry = targets.get(name);
    return entry && entry.until > (removedAt.get(name) ?? Number.POSITIVE_INFINITY)
      ? entry.target
      : null;
  };
  const renameOf = (name: string): string | null =>
    listed.has(name) ? (listed.get(name)?.renamedTo ?? null) : inForce(retired.renames, name);

  return (name) => {
    const current = listed.get(name);
    if (current) return current;
    // Homebrew points an old name at the newest one when a target is renamed again, but
    // only while both entries are listed. A target with no indexed history has no page.
    const seen = new Set([name]);
    let renamedTo: string | null = null;
    let next = renameOf(name);
    while (next !== null && !seen.has(next) && removedAt.has(next)) {
      renamedTo = next;
      seen.add(next);
      next = removedAt.get(next) === null ? null : renameOf(next);
    }
    return { renamedTo, migratedTo: inForce(retired.migrations, name) };
  };
}

/**
 * Flag packages whose file is gone from the tap at HEAD. The present-at-HEAD set is
 * authoritative (relocation-proof); for each absent package, its latest commit_index
 * row is the deletion, giving removed_at + the removing commit. Idempotent, and it
 * clears the flag if a package is later re-added. Runs after L0–L2 on a full crawl.
 */
export function reconcileRemovals(db: DatabaseSync, source: Source, ref = "HEAD"): number {
  const present = presentPackages(source.repoDir, source.dir, source.packageOf, ref);

  db.exec("CREATE TEMP TABLE IF NOT EXISTS _present (name TEXT PRIMARY KEY)");
  db.exec("DELETE FROM _present");
  const ins = db.prepare("INSERT OR IGNORE INTO _present (name) VALUES (?)");
  db.exec("BEGIN");
  for (const name of present) ins.run(name);
  db.exec("COMMIT");

  const removed = (
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM packages
          WHERE source = ? AND removed_at IS NULL
            AND name NOT IN (SELECT name FROM _present)`,
      )
      .get(source.id) as { count: number }
  ).count;

  db.prepare(
    `UPDATE packages
            SET removed_at = (SELECT committed_at FROM commit_index ci
                               WHERE ci.package_id = packages.id AND ci.is_mainline = 1
                               ORDER BY history_order DESC LIMIT 1),
                removed_commit = (SELECT commit_sha FROM commit_index ci
                                   WHERE ci.package_id = packages.id AND ci.is_mainline = 1
                                   ORDER BY history_order DESC LIMIT 1)
          WHERE source = ? AND name NOT IN (SELECT name FROM _present)`,
  ).run(source.id);

  // Reinstated: a previously-removed package that's present again.
  db.prepare(
    `UPDATE packages
        SET removed_at = NULL, removed_commit = NULL, renamed_to = NULL, migrated_to = NULL
      WHERE source = ?
        AND (removed_at IS NOT NULL OR renamed_to IS NOT NULL OR migrated_to IS NOT NULL)
        AND name IN (SELECT name FROM _present)`,
  ).run(source.id);

  const removedAt = new Map(
    (
      db.prepare("SELECT name, removed_at FROM packages WHERE source = ?").all(source.id) as {
        name: string;
        removed_at: number | null;
      }[]
    ).map((row) => [row.name, row.removed_at]),
  );
  const replacementOf = replacementResolver(source, ref, removedAt);
  const setReplacement = db.prepare(
    "UPDATE packages SET renamed_to = ?, migrated_to = ? WHERE source = ? AND name = ?",
  );
  db.exec("BEGIN");
  for (const name of removedAt.keys()) {
    if (present.has(name)) continue;
    const { renamedTo, migratedTo } = replacementOf(name);
    setReplacement.run(renamedTo, migratedTo, source.id, name);
  }
  db.exec("COMMIT");

  db.exec("DROP TABLE _present");
  return removed;
}
