import { MACOS_RELEASE_ORDER } from "../../site/src/lib/macos-releases.ts";

const PLATFORM_BLOCK = /^on_([a-z_]+)(?:\s+:(or_newer|or_older))?\s+do\s*(?:#.*)?$/;
const SYSTEM_BLOCK =
  /^on_system\s+:linux,\s*macos:\s*:([a-z_]+?)(?:_(or_newer|or_older))?\s+do\s*(?:#.*)?$/;
// A lower index wins. Linux follows all macOS releases. Intel is the only
// architecture with a macOS release before Big Sur in Homebrew's cask DSL.
export const unlistedRelease = "(unlisted macOS)";
const releases = [unlistedRelease, ...[...MACOS_RELEASE_ORDER.keys()].reverse()];
const knownPlatforms = new Set(["arm", "intel", "macos", "linux", ...MACOS_RELEASE_ORDER.keys()]);
const oldestArmIndex = releases.indexOf("big_sur");
export const preferredPlatforms = releases.concat("linux").flatMap((os, index) =>
  (os === "linux" || index <= oldestArmIndex ? ["arm", "intel"] : ["intel"]).map((arch) => ({
    os,
    arch,
  })),
);
export type Platform = (typeof preferredPlatforms)[number];

/** The platform that stands for a package: Apple Silicon on the newest known macOS. */
export const representativePlatform = preferredPlatforms.find(
  (p) => p.os !== unlistedRelease,
) as Platform;

export function matchesPlatform(platform: Platform, name: string, range?: string): boolean {
  if (name === "arm" || name === "intel") return platform.arch === name;
  if (name === "linux" || name === "macos") return (platform.os === "linux") === (name === "linux");
  if (platform.os === "linux") return false;
  const release = MACOS_RELEASE_ORDER.get(name) ?? Infinity;
  const current = MACOS_RELEASE_ORDER.get(platform.os) ?? Infinity;
  if (range === "or_newer") return current >= release;
  if (range === "or_older") return current <= release;
  return current === release;
}

/** What an `on_*` block covers; null when the statement does not open one. */
export function platformBlock(
  statement: string,
): { unlisted: boolean; includes(platform: Platform): boolean } | null {
  const condition = PLATFORM_BLOCK.exec(statement) ?? SYSTEM_BLOCK.exec(statement);
  const name = condition?.[1];
  if (!name) return null;
  const withLinux = statement.startsWith("on_system ");
  return {
    unlisted: !knownPlatforms.has(name),
    includes: (p) => (withLinux && p.os === "linux") || matchesPlatform(p, name, condition[2]),
  };
}
