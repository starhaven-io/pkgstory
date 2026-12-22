import {
  MAC_OS_X_VERSIONS,
  MACOS_RELEASE_ORDER,
  MACOS_VERSIONS,
  OS_X_VERSIONS,
} from "../../site/src/lib/macos-releases.ts";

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

function matchesPlatform(platform: Platform, name: string, range?: string): boolean {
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

const CPU_TEST = /^Hardware::CPU\.(?:([a-z_0-9]+)\?|type\s*==\s*:([a-z_0-9]+))$/;
const RELEASE_TEST =
  /^MacOS\.(?:version|release)\s*(<=|>=|==|<|>)\s*(?::([a-z_]+)|(["']?)([\d.]+)\3)$/;
// Old casks also name a release by number or without its underscore.
const releaseOrder = new Map(
  [...MAC_OS_X_VERSIONS, ...OS_X_VERSIONS, ...MACOS_VERSIONS].flatMap(([name, number], order) =>
    [name, name.replaceAll("_", ""), number].map((key) => [key, order] as const),
  ),
);
const cpuTests = new Map<string, (platform: Platform) => boolean>([
  ["intel", (p) => p.arch === "intel"],
  ["ppc", () => false],
  ["is_32_bit", () => false],
  ["is_64_bit", () => true],
]);
const comparisons: Record<string, (a: number, b: number) => boolean> = {
  "<=": (a, b) => a <= b,
  ">=": (a, b) => a >= b,
  "==": (a, b) => a === b,
  "<": (a, b) => a < b,
  ">": (a, b) => a > b,
};

function platformTest(source: string): ((platform: Platform) => boolean) | null {
  const cpu = CPU_TEST.exec(source);
  if (cpu) return cpuTests.get(cpu[1] ?? cpu[2] ?? "") ?? null;
  const [, operator = "", name, , number] = RELEASE_TEST.exec(source) ?? [];
  const compare = comparisons[operator];
  if (!compare) return null;
  const bound = releaseOrder.get(name ?? number ?? "") ?? Infinity;
  return (p) => p.os !== "linux" && compare(releaseOrder.get(p.os) ?? Infinity, bound);
}

/** Which platforms satisfy a historical `if` condition; null when any part is unrecognized. */
export function platformCondition(source: string): ((platform: Platform) => boolean) | null {
  const alternatives: ((platform: Platform) => boolean)[][] = [];
  for (const alternative of source.split(/\s(?:\|\||or)\s/)) {
    const tests = alternative.split(/\s(?:&&|and)\s/).map((term) => platformTest(term.trim()));
    if (!tests.every((test) => test !== null)) return null;
    alternatives.push(tests);
  }
  return (p) => alternatives.some((tests) => tests.every((test) => test(p)));
}
