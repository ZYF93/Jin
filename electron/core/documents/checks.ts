/**
 * Document checks (item 30): broken links, glossary/terminology consistency
 * and outline diffs across extracted documents (markdown included — the
 * caller feeds every document's outline/links/text through one shape).
 */
import { dirname, join, normalize } from "node:path";
import type { DocumentSection } from "./extract";
import type {
  BrokenLink,
  DocumentHealthReport,
  OutlineDiff,
  TermIssue,
} from "../../../shared/document-health";

export type { BrokenLink, DocumentHealthReport, OutlineDiff, TermIssue };

export interface DocumentFacts {
  path: string;
  title: string;
  text: string;
  sections: DocumentSection[];
  links: string[];
}

/** GitHub-style heading anchor slug. */
export function anchorSlug(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function isExternal(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}

/**
 * Broken-link check: relative targets must resolve to a known project file;
 * `#anchor` targets (same file or `other.md#anchor`) must match a heading
 * slug in that document. External URLs are not fetched (offline, honest).
 */
export function checkDocumentLinks(
  documents: readonly DocumentFacts[],
  knownFiles: ReadonlySet<string>,
): BrokenLink[] {
  const broken: BrokenLink[] = [];
  const byPath = new Map(documents.map((doc) => [doc.path, doc]));
  for (const doc of documents) {
    const ownAnchors = new Set(doc.sections.map((section) => anchorSlug(section.title)));
    for (const rawTarget of doc.links) {
      const target = rawTarget.trim();
      if (!target || isExternal(target)) continue;
      const [pathPart, anchorPart] = target.split("#", 2) as [string, string | undefined];
      let resolved = doc.path;
      if (pathPart) {
        let decoded = pathPart;
        try {
          decoded = decodeURIComponent(pathPart);
        } catch {
          broken.push({ from: doc.path, target, reason: "malformed percent-encoding" });
          continue;
        }
        resolved = decoded.startsWith("/")
          ? decoded.slice(1)
          : normalize(join(dirname(doc.path), decoded)).replace(/\\/g, "/");
        if (resolved.startsWith("../") || resolved === "..") {
          broken.push({ from: doc.path, target, reason: "link escapes the project" });
          continue;
        }
        if (!knownFiles.has(resolved)) {
          broken.push({ from: doc.path, target, reason: `target file not found: ${resolved}` });
          continue;
        }
      }
      if (anchorPart) {
        const targetDoc = byPath.get(resolved);
        const anchors =
          resolved === doc.path
            ? ownAnchors
            : targetDoc
              ? new Set(targetDoc.sections.map((section) => anchorSlug(section.title)))
              : null;
        if (anchors && !anchors.has(decodeURIComponent(anchorPart).toLowerCase())) {
          broken.push({
            from: doc.path,
            target,
            reason: `no heading anchor #${anchorPart} in ${resolved}`,
          });
        }
      }
    }
  }
  return broken;
}

/**
 * Glossary: preferred term -> aliases that should not be used. Matching is
 * case-insensitive for Latin terms and exact for CJK; occurrences of the
 * preferred term itself never count against an alias that contains it.
 */
export type Glossary = Record<string, string[]>;

export function parseGlossary(value: unknown): Glossary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const glossary: Glossary = {};
  for (const [preferred, aliases] of Object.entries(value as Record<string, unknown>)) {
    if (!preferred.trim() || !Array.isArray(aliases)) continue;
    const clean = aliases
      .filter((alias): alias is string => typeof alias === "string" && alias.trim().length > 0)
      .map((alias) => alias.trim())
      .filter((alias) => alias.toLowerCase() !== preferred.trim().toLowerCase());
    if (clean.length > 0) glossary[preferred.trim()] = clean;
  }
  return glossary;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  const lowerHaystack = haystack.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let count = 0;
  let index = lowerHaystack.indexOf(lowerNeedle);
  while (index >= 0) {
    count += 1;
    index = lowerHaystack.indexOf(lowerNeedle, index + lowerNeedle.length);
  }
  return count;
}

export function checkGlossary(
  documents: readonly DocumentFacts[],
  glossary: Glossary,
): TermIssue[] {
  const issues: TermIssue[] = [];
  for (const doc of documents) {
    for (const [preferred, aliases] of Object.entries(glossary)) {
      for (const alias of aliases) {
        const count = countOccurrences(doc.text, alias);
        if (count === 0) continue;
        issues.push({
          path: doc.path,
          found: alias,
          preferred,
          count,
          reason: `Use "${preferred}" instead of "${alias}" (${count} occurrence${count === 1 ? "" : "s"}).`,
        });
      }
    }
  }
  return issues.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
}

/** Outline diff between two section lists (previous scan vs current). */
export function diffOutline(
  path: string,
  before: readonly DocumentSection[],
  after: readonly DocumentSection[],
): OutlineDiff {
  const beforeByTitle = new Map(before.map((section) => [section.title, section]));
  const afterByTitle = new Map(after.map((section) => [section.title, section]));
  const added = after.filter((section) => !beforeByTitle.has(section.title)).map((s) => s.title);
  const removed = before.filter((section) => !afterByTitle.has(section.title)).map((s) => s.title);
  const moved = after
    .filter((section) => {
      const previous = beforeByTitle.get(section.title);
      return previous !== undefined && previous.level !== section.level;
    })
    .map((section) => ({
      title: section.title,
      fromLevel: beforeByTitle.get(section.title)!.level,
      toLevel: section.level,
    }));
  return { path, added, removed, moved };
}

export function buildDocumentHealth(input: {
  documents: readonly DocumentFacts[];
  knownFiles: ReadonlySet<string>;
  glossary?: Glossary;
  previousOutlines?: ReadonlyMap<string, DocumentSection[]>;
  warnings?: string[];
}): DocumentHealthReport {
  const outlineDiffs: OutlineDiff[] = [];
  if (input.previousOutlines) {
    for (const doc of input.documents) {
      const before = input.previousOutlines.get(doc.path);
      if (!before) continue;
      const diff = diffOutline(doc.path, before, doc.sections);
      if (diff.added.length || diff.removed.length || diff.moved.length) outlineDiffs.push(diff);
    }
  }
  return {
    documents: input.documents.map((doc) => ({
      path: doc.path,
      title: doc.title,
      sections: doc.sections.length,
      links: doc.links.length,
      words: doc.text.split(/\s+/).filter(Boolean).length,
    })),
    brokenLinks: checkDocumentLinks(input.documents, input.knownFiles),
    termIssues: checkGlossary(input.documents, input.glossary ?? {}),
    outlineDiffs,
    warnings: input.warnings ?? [],
  };
}
