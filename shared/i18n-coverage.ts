/**
 * i18n orphan/coverage analysis (E批 13), pure so it is unit-testable;
 * `scripts/i18n-coverage.ts` does the file IO around it.
 *
 * A key counts as referenced when it appears as a string literal anywhere
 * in the scanned sources, or when a t()/translate() template literal builds keys under its
 * prefix (`` t(`operation.${kind}`) `` keeps every `operation.*` key);
 * unrelated template strings like `proposal.${key} is missing` do not.
 * Anything else is an orphan: dead copy in both dictionaries that no
 * surface can reach. Test files are scanned too — a key only a test names
 * is still a key the code under test can emit.
 */

export interface I18nCoverage {
  total: number;
  /** Keys referenced by an exact string literal. */
  literal: string[];
  /** Template-literal key prefixes found, e.g. "operation.". */
  dynamicPrefixes: string[];
  /** Keys kept alive only by a dynamic prefix. */
  dynamic: string[];
  /** Keys nothing references. */
  orphans: string[];
  /** (literal + dynamic) / total; 1 when there are no keys. */
  coverage: number;
}

const KEY_LINE = /^\s*"([\w.]+)":/gm;

/** Dictionary keys from shared/i18n.ts source, split at the zh block. */
export function parseDictionaryKeys(source: string): { en: string[]; zh: string[] } {
  const zhStart = source.indexOf("const zh");
  const enBlock = zhStart === -1 ? source : source.slice(0, zhStart);
  const zhBlock = zhStart === -1 ? "" : source.slice(zhStart);
  const keys = (block: string): string[] => [...block.matchAll(KEY_LINE)].map((match) => match[1]);
  return { en: keys(enBlock), zh: keys(zhBlock) };
}

export function analyzeI18nCoverage(
  keys: readonly string[],
  sources: readonly string[],
): I18nCoverage {
  const joined = sources.join("\n");
  const dynamicPrefixes = [
    ...new Set(
      [...joined.matchAll(/(?:\bt|translate)\(\s*`([\w.]+\.)\$\{/g)].map(
        (match) => match[1] as string,
      ),
    ),
  ].sort();
  const literal: string[] = [];
  const dynamic: string[] = [];
  const orphans: string[] = [];
  for (const key of keys) {
    if (
      joined.includes(`"${key}"`) ||
      joined.includes(`'${key}'`) ||
      joined.includes(`\`${key}\``)
    ) {
      literal.push(key);
    } else if (dynamicPrefixes.some((prefix) => key.startsWith(prefix))) {
      dynamic.push(key);
    } else {
      orphans.push(key);
    }
  }
  return {
    total: keys.length,
    literal,
    dynamicPrefixes,
    dynamic,
    orphans,
    coverage: keys.length === 0 ? 1 : (literal.length + dynamic.length) / keys.length,
  };
}
