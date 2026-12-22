import {
  type Platform,
  platformBlock,
  platformCondition,
  preferredPlatforms,
  unlistedRelease,
} from "./platform.ts";

export interface ParsedCask {
  version: string | null;
}

const VERSION = /^version[ \t]+(?:(["'])([^"'\r\n]+)\1|:(latest)\b)/;
const TOP_LEVEL_VERSION = /^ {2}version[ \t]+(?:(["'])([^"'\r\n]+)\1|:(latest)\b)/m;
const BRANCH = /^(if|elsif|when)\s/;
interface Block {
  platforms: Platform[];
  unlisted: boolean;
  otherwise?: Platform[];
  cases?: Platform[];
}

export function parseCask(src: string): ParsedCask {
  const common = TOP_LEVEL_VERSION.exec(src);
  if (common) return { version: common[2] ?? common[3] ?? null };

  let bestRank = Infinity;
  let version: string | null = null;
  const blocks: Block[] = [{ platforms: preferredPlatforms, unlisted: false }];
  for (const line of src.split("\n")) {
    const indent = line.search(/\S/);
    if (indent < 2 || line[indent] === "#" || indent % 2 !== 0) continue;
    const depth = indent / 2;
    // Only a platform block can introduce another level of package metadata.
    // This excludes similarly named calls inside livecheck and Ruby hooks.
    const parent = blocks[depth - 1];
    const otherwise = blocks[depth]?.otherwise;
    if (blocks.length > depth) blocks.length = depth;
    if (!parent || parent.platforms.length === 0) continue;
    const statement = line.slice(indent);
    const literal = VERSION.exec(statement);
    if (literal) {
      // Only an explicit unlisted release can outrank the newest known macOS.
      const firstPlatform = parent.platforms.find(
        (p) => parent.unlisted || p.os !== unlistedRelease,
      );
      if (!firstPlatform) continue;
      const rank = preferredPlatforms.indexOf(firstPlatform);
      if (rank < bestRank) {
        version = literal[2] ?? literal[3] ?? null;
        if (rank === 0) return { version };
        bestRank = rank;
      }
      continue;
    }
    if (/^language\s+["'][^#]*,\s*default:\s*true\s+do\s*(?:#.*)?$/.test(statement)) {
      blocks[depth] = { platforms: parent.platforms, unlisted: parent.unlisted };
      continue;
    }
    if (/^else\s*(?:#.*)?$/.test(statement)) {
      if (otherwise) blocks[depth] = { platforms: otherwise, unlisted: parent.unlisted };
      continue;
    }
    if (/^case\s+MacOS\.(?:version|release)\s*(?:#.*)?$/.test(statement)) {
      const { platforms, unlisted } = parent;
      blocks[depth] = { platforms, unlisted, otherwise: platforms, cases: platforms };
      continue;
    }
    const branch = BRANCH.exec(statement)?.[1];
    if (branch) {
      // `when` may sit level with its `case` or one step inside it.
      const candidates =
        branch === "if" ? parent.platforms : (otherwise ?? (branch === "when" && parent.cases));
      const source = statement
        .slice(branch.length)
        .replace(/\s#.*$/, "")
        .trim();
      const matches = platformCondition(
        branch === "when"
          ? source
              .split(",")
              .map((value) => `MacOS.version == ${value.trim()}`)
              .join(" or ")
          : source,
      );
      if (!candidates || !matches) continue;
      blocks[depth] = {
        platforms: candidates.filter(matches),
        otherwise: candidates.filter((platform) => !matches(platform)),
        unlisted: parent.unlisted,
      };
      continue;
    }
    const condition = platformBlock(statement);
    if (condition) {
      blocks[depth] = {
        platforms: parent.platforms.filter(condition.includes),
        unlisted: parent.unlisted || condition.unlisted,
      };
    }
  }
  return { version };
}
