import { platformBlock, representativePlatform } from "./platform.ts";
import { continuedStatement } from "./ruby.ts";

export interface Stanza {
  date: string | null; // "YYYY-MM-DD" as authored — may be a future, scheduled date
  reason: string | null; // predicate phrasing, reads after "… because it"
}

export interface Lifecycle {
  deprecate: Stanza | null;
  disable: Stanza | null;
}

// Homebrew's lifecycle stanzas, top-level or inside an on_* block. Each carries an
// optional `date:` — often a *future* scheduled date; brew only applies the stanza
// once that date has passed — and a `because:` that is a quoted string or a symbol
// (:repo_archived, :discontinued, …). Both stanzas are kept verbatim; which is
// in effect is a read-time decision against today's date, not the parser's job.
// Indentation before these keywords is any whitespace except a line terminator, never
// \s: in multiline mode \s spans newlines, so every line start of a blank run would
// rescan the whole run.
const DISABLE = /^[^\S\r\n\u2028\u2029]*disable!/gm;
const DEPRECATE = /^[^\S\r\n\u2028\u2029]*deprecate!/gm;
const DATE = /\bdate:\s*"([^"]+)"/;
const BECAUSE_STR = /\bbecause:\s*"((?:[^"\\]|\\.)*)"/;
const BECAUSE_SYM = /\bbecause:\s*:([a-z0-9_]+)/i;

// Homebrew's canonical `because:` symbols → predicate phrasing that reads after
// "… because it" (mirrors brew's own wording). String reasons are already predicates;
// an unknown symbol falls back to "is <words>" so the sentence stays grammatical.
const REASON_PHRASES: Record<string, string> = {
  does_not_build: "does not build",
  no_license: "has no license",
  repo_archived: "has an archived upstream repository",
  repo_removed: "has a removed upstream repository",
  unmaintained: "is not maintained upstream",
  unreachable: "is no longer reliably reachable upstream",
  unsupported: "is not supported upstream",
  deprecated_upstream: "is deprecated upstream",
  versioned_formula: "is a versioned formula",
  discontinued: "is discontinued upstream",
  moved_to_mas: "is now exclusively distributed on the Mac App Store",
  no_longer_available: "is no longer available upstream",
  no_longer_meets_criteria: "no longer meets the criteria for acceptable casks",
  checksum_mismatch: "was built with a mismatched checksum",
  fails_gatekeeper_check: "fails the macOS Gatekeeper check",
};

export function reasonPhrase(symbol: string): string {
  return REASON_PHRASES[symbol] ?? `is ${symbol.replace(/_/g, " ")}`;
}

function argsOf(args: string): Stanza {
  const date = args.match(DATE)?.[1] ?? null;
  const str = args.match(BECAUSE_STR)?.[1];
  if (str != null) return { date, reason: str.replace(/\\(.)/g, "$1") };
  const sym = args.match(BECAUSE_SYM)?.[1];
  return { date, reason: sym ? reasonPhrase(sym) : null };
}

// A stanza inside on_intel, on_linux or an older release's block leaves the package
// available on the platform its page describes, so walk out through the enclosing blocks.
function appliesToPackage(src: string, index: number, indent: number): boolean {
  let outer = indent;
  for (const line of src.slice(0, index).split("\n").reverse()) {
    const depth = line.search(/\S/);
    if (depth === -1 || depth >= outer) continue;
    outer = depth;
    if (platformBlock(line.slice(depth))?.includes(representativePlatform) === false) return false;
  }
  return true;
}

function stanza(src: string, keyword: RegExp): Stanza | null {
  for (const match of src.matchAll(keyword)) {
    if (!appliesToPackage(src, match.index, match[0].search(/\S/))) continue;
    return argsOf(continuedStatement(src, match.index + match[0].length));
  }
  return null;
}

/** The deprecate!/disable! stanzas covering the representative platform (date + reason each). */
export function parseLifecycle(src: string): Lifecycle {
  return { deprecate: stanza(src, DEPRECATE), disable: stanza(src, DISABLE) };
}
