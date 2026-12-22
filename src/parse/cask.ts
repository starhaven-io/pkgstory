import {
  matchesPlatform,
  type Platform,
  platformBlock,
  preferredPlatforms,
  unlistedRelease,
} from "./platform.ts";

export interface ParsedCask {
  version: string | null;
}

const VERSION = /^version[ \t]+(?:(["'])([^"'\r\n]+)\1|:(latest)\b)/;
const TOP_LEVEL_VERSION = /^ {2}version[ \t]+(?:(["'])([^"'\r\n]+)\1|:(latest)\b)/m;
const CONDITIONAL =
  /^(if|elsif)\s+(?:Hardware::CPU\.intel\?|MacOS\.(?:version|release)\s*<=\s*:([a-z_]+))\s*(?:#.*)?$/;
interface Block {
  platforms: Platform[];
  unlisted: boolean;
  otherwise?: Platform[];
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
    const conditional = CONDITIONAL.exec(statement);
    if (conditional) {
      const candidates = conditional[1] === "if" ? parent.platforms : otherwise;
      if (!candidates) continue;
      const selected: Platform[] = [];
      const remaining: Platform[] = [];
      for (const platform of candidates) {
        const matches = conditional[2]
          ? matchesPlatform(platform, conditional[2], "or_older")
          : platform.arch === "intel";
        (matches ? selected : remaining).push(platform);
      }
      blocks[depth] = { platforms: selected, otherwise: remaining, unlisted: parent.unlisted };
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
