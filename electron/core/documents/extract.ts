/**
 * Binary document extraction (41-item C group, item 30): DOCX / PDF / EPUB
 * with no new dependencies.
 *
 * DOCX and EPUB are ZIP containers — read with a small central-directory
 * reader over node:zlib (stored + deflate), with zip-bomb caps. PDF text
 * comes from content streams (FlateDecode via zlib, Tj/TJ operators,
 * literal + hex strings); encrypted or object-stream-only PDFs degrade to
 * an explicit warning instead of invented text.
 *
 * Output mirrors the markdown document extractor's shape (outline sections
 * + links) so binary documents join the same unified architecture scan.
 */
import { inflateRawSync, inflateSync } from "node:zlib";

export type BinaryDocumentKind = "docx" | "pdf" | "epub";

export interface DocumentSection {
  title: string;
  level: number;
  /** 1-based line in the extracted text. */
  line: number;
}

export interface ExtractedDocument {
  kind: BinaryDocumentKind;
  title: string;
  text: string;
  sections: DocumentSection[];
  /** Raw link targets as written (relative paths, anchors, URLs). */
  links: string[];
  warnings: string[];
}

export function binaryDocumentKind(path: string): BinaryDocumentKind | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".epub")) return "epub";
  return null;
}

const MAX_ENTRIES = 2_000;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** Read a ZIP container into memory with decompression caps. */
export function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  // End of central directory: scan the tail for the signature.
  let eocd = -1;
  const tailStart = Math.max(0, buffer.length - 65_557);
  for (let index = buffer.length - 22; index >= tailStart; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a ZIP container (no end-of-central-directory).");
  const count = buffer.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES)
    throw new Error(`ZIP has ${count} entries; refusing over ${MAX_ENTRIES}.`);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("Corrupt ZIP central directory.");
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;
    if (!name || name.endsWith("/")) continue;
    // Entry names are map keys only, never filesystem paths — but a
    // traversal name signals a hostile container; skip it outright.
    if (name.includes("..") || name.startsWith("/") || name.includes("\\")) continue;
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error(`ZIP entry ${name} expands past ${MAX_ENTRY_BYTES} bytes; refusing.`);
    }
    total += uncompressedSize;
    if (total > MAX_TOTAL_BYTES) throw new Error("ZIP expands past the total size cap; refusing.");
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local header for ${name}.`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    else throw new Error(`Unsupported ZIP compression method ${method} for ${name}.`);
    entries.set(name, data);
  }
  return entries;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function sectionsFromLines(
  lines: string[],
  headings: Array<{ text: string; level: number }>,
): {
  sections: DocumentSection[];
} {
  const sections: DocumentSection[] = [];
  const queue = [...headings];
  lines.forEach((line, index) => {
    const next = queue[0];
    if (next && line.trim() === next.text.trim()) {
      sections.push({ title: next.text.trim(), level: next.level, line: index + 1 });
      queue.shift();
    }
  });
  return { sections };
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

export function extractDocx(buffer: Buffer): ExtractedDocument {
  const entries = readZipEntries(buffer);
  const documentXml = entries.get("word/document.xml")?.toString("utf8");
  if (!documentXml) throw new Error("DOCX has no word/document.xml.");
  // Hyperlink targets live in the relationships part.
  const rels = new Map<string, string>();
  const relsXml = entries.get("word/_rels/document.xml.rels")?.toString("utf8") ?? "";
  for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(match[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(match[0])?.[1];
    if (id && target) rels.set(id, decodeXmlEntities(target));
  }
  const links: string[] = [];
  for (const match of documentXml.matchAll(/<w:hyperlink\b[^>]*r:id="([^"]+)"/g)) {
    const target = rels.get(match[1]!);
    if (target) links.push(target);
  }
  const lines: string[] = [];
  const headings: Array<{ text: string; level: number }> = [];
  for (const paragraph of documentXml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const body = paragraph[1] ?? "";
    const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(body)?.[1] ?? "";
    const outline = /<w:outlineLvl\b[^>]*w:val="(\d+)"/.exec(body)?.[1];
    const text = decodeXmlEntities(
      [...body.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1] ?? "").join("") +
        (/<w:tab\b/.test(body) ? "\t" : ""),
    ).trim();
    if (!text) continue;
    lines.push(text);
    const headingMatch = /heading\s*([1-6])/i.exec(style) ?? /^标题\s*([1-6])/.exec(style);
    if (headingMatch) headings.push({ text, level: Number(headingMatch[1]) });
    else if (outline !== undefined) headings.push({ text, level: Number(outline) + 1 });
  }
  const coreTitle = entries.get("docProps/core.xml")?.toString("utf8") ?? "";
  const title =
    decodeXmlEntities(/<dc:title>([\s\S]*?)<\/dc:title>/.exec(coreTitle)?.[1] ?? "").trim() ||
    headings[0]?.text ||
    lines[0]?.slice(0, 80) ||
    "";
  const { sections } = sectionsFromLines(lines, headings);
  return { kind: "docx", title, text: lines.join("\n"), sections, links, warnings: [] };
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

function stripHtml(html: string): {
  lines: string[];
  headings: Array<{ text: string; level: number }>;
  links: string[];
} {
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"/gi)].map((m) =>
    decodeXmlEntities(m[1] ?? ""),
  );
  const headings: Array<{ text: string; level: number }> = [];
  const withBreaks = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
      const text = decodeXmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
      if (text) headings.push({ text, level: Number(level) });
      return `\n${text}\n`;
    })
    .replace(/<\/(p|div|li|tr|blockquote|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  const lines = decodeXmlEntities(withBreaks)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return { lines, headings, links };
}

export function extractEpub(buffer: Buffer): ExtractedDocument {
  const entries = readZipEntries(buffer);
  const container = entries.get("META-INF/container.xml")?.toString("utf8") ?? "";
  const opfPath =
    /full-path="([^"]+)"/.exec(container)?.[1] ??
    [...entries.keys()].find((name) => name.endsWith(".opf"));
  if (!opfPath || !entries.has(opfPath)) throw new Error("EPUB has no package document (OPF).");
  const opf = entries.get(opfPath)!.toString("utf8");
  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const manifest = new Map<string, string>();
  for (const match of opf.matchAll(/<item\b[^>]*>/g)) {
    const id = /\bid="([^"]+)"/.exec(match[0])?.[1];
    const href = /\bhref="([^"]+)"/.exec(match[0])?.[1];
    if (id && href) manifest.set(id, decodeURIComponent(href));
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)].map((m) => m[1]!);
  const order = spine.length > 0 ? spine : [...manifest.keys()];
  const lines: string[] = [];
  const headings: Array<{ text: string; level: number }> = [];
  const links: string[] = [];
  const warnings: string[] = [];
  for (const id of order) {
    const href = manifest.get(id);
    if (!href || !/\.(x?html?|xml)$/i.test(href)) continue;
    const entry =
      entries.get(`${opfDir}${href}`) ??
      entries.get(href) ??
      [...entries.entries()].find(([name]) => name.endsWith(`/${href}`))?.[1];
    if (!entry) {
      warnings.push(`EPUB spine item missing from container: ${href}`);
      continue;
    }
    const parsed = stripHtml(entry.toString("utf8"));
    lines.push(...parsed.lines);
    headings.push(...parsed.headings);
    links.push(...parsed.links);
  }
  const title =
    decodeXmlEntities(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/.exec(opf)?.[1] ?? "").trim() ||
    headings[0]?.text ||
    "";
  const { sections } = sectionsFromLines(lines, headings);
  return { kind: "epub", title, text: lines.join("\n"), sections, links, warnings };
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

function decodePdfLiteral(raw: string): string {
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[index + 1] ?? "";
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (/[0-7]/.test(next)) {
      const octal = raw.slice(index + 1, index + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
      out += String.fromCharCode(Number.parseInt(octal, 8));
      index += octal.length;
      continue;
    } else out += next;
    index += 1;
  }
  return out;
}

function decodePdfHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const bytes = Buffer.from(clean.length % 2 ? `${clean}0` : clean, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE with BOM (common for CJK titles/strings).
    let out = "";
    for (let index = 2; index + 1 < bytes.length; index += 2) {
      out += String.fromCharCode(bytes.readUInt16BE(index));
    }
    return out;
  }
  return bytes.toString("latin1");
}

function pdfStreamText(content: string): string[] {
  const lines: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current.trim()) lines.push(current.replace(/\s+/g, " ").trim());
    current = "";
  };
  // Tokenize the text-showing operators; positioning operators break lines.
  const tokenRe =
    /\((?:\\.|[^()\\])*\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]+)>\s*Tj|\[((?:\((?:\\.|[^()\\])*\)|<[0-9A-Fa-f\s]+>|-?\d+(?:\.\d+)?|\s)+)\]\s*TJ|\b(Td|TD|ET)\b|\b(T\*)/g;
  for (const match of content.matchAll(tokenRe)) {
    if (match[3] || match[4]) {
      flush();
      continue;
    }
    if (match[0].startsWith("(")) {
      const literal = /^\(((?:\\.|[^()\\])*)\)/.exec(match[0])?.[1] ?? "";
      current += decodePdfLiteral(literal);
      if (match[0].trimEnd().endsWith("'") || match[0].trimEnd().endsWith('"')) flush();
    } else if (match[1] !== undefined) {
      current += decodePdfHex(match[1]);
    } else if (match[2] !== undefined) {
      for (const part of match[2].matchAll(
        /\(((?:\\.|[^()\\])*)\)|<([0-9A-Fa-f\s]+)>|(-?\d+(?:\.\d+)?)/g,
      )) {
        if (part[1] !== undefined) current += decodePdfLiteral(part[1]);
        else if (part[2] !== undefined) current += decodePdfHex(part[2]);
        else if (part[3] !== undefined && Number(part[3]) < -120) current += " ";
      }
    }
  }
  flush();
  return lines;
}

export function extractPdf(buffer: Buffer): ExtractedDocument {
  const warnings: string[] = [];
  const raw = buffer.toString("latin1");
  if (!raw.startsWith("%PDF-")) throw new Error("Not a PDF file (missing %PDF- header).");
  if (/\/Encrypt\b/.test(raw)) {
    warnings.push("PDF is encrypted; text extraction may be incomplete.");
  }
  const lines: string[] = [];
  let streamCount = 0;
  let decodedCount = 0;
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    streamCount += 1;
    const body = Buffer.from(match[1] ?? "", "latin1");
    // The dictionary precedes the stream keyword; look back for the filter.
    const dictStart = Math.max(0, (match.index ?? 0) - 600);
    const dict = raw.slice(dictStart, match.index ?? 0);
    let content: string | null = null;
    if (/FlateDecode/.test(dict)) {
      try {
        content = inflateSync(body, { maxOutputLength: MAX_ENTRY_BYTES }).toString("latin1");
      } catch {
        try {
          content = inflateRawSync(body, { maxOutputLength: MAX_ENTRY_BYTES }).toString("latin1");
        } catch {
          content = null;
        }
      }
    } else if (!/\/Filter\b/.test(dict)) {
      content = body.toString("latin1");
    }
    if (content === null) continue;
    if (!/\b(Tj|TJ|BT)\b/.test(content)) continue;
    decodedCount += 1;
    lines.push(...pdfStreamText(content));
  }
  if (streamCount > 0 && decodedCount === 0) {
    warnings.push(
      "No decodable PDF content streams (unsupported filter or object streams); outline only.",
    );
  }
  // Outline titles + metadata title.
  const outlineTitles = [...raw.matchAll(/\/Title\s*\(((?:\\.|[^()\\])*)\)/g)].map((m) =>
    decodePdfLiteral(m[1] ?? "").trim(),
  );
  const hexTitles = [...raw.matchAll(/\/Title\s*<([0-9A-Fa-f\s]+)>/g)].map((m) =>
    decodePdfHex(m[1] ?? "").trim(),
  );
  const title = [...outlineTitles, ...hexTitles].find(Boolean) ?? lines[0]?.slice(0, 80) ?? "";
  const links = [...raw.matchAll(/\/URI\s*\(((?:\\.|[^()\\])*)\)/g)].map((m) =>
    decodePdfLiteral(m[1] ?? ""),
  );
  // Sections: outline titles found in text, else numbered heading lines.
  const headings: Array<{ text: string; level: number }> = [];
  for (const candidate of [...outlineTitles, ...hexTitles]) {
    if (candidate && lines.some((line) => line.trim() === candidate)) {
      headings.push({ text: candidate, level: 1 });
    }
  }
  if (headings.length === 0) {
    for (const line of lines) {
      if (/^(\d+(\.\d+)*)[、.\s]\s*\S/.test(line) && line.length <= 80) {
        headings.push({ text: line, level: (line.match(/\./g)?.length ?? 0) + 1 });
      } else if (/^第[0-9一二三四五六七八九十百千]+[章卷节回部]/.test(line) && line.length <= 80) {
        headings.push({ text: line, level: 1 });
      }
    }
  }
  const { sections } = sectionsFromLines(lines, headings.slice(0, 200));
  return { kind: "pdf", title, text: lines.join("\n"), sections, links, warnings };
}

export function extractBinaryDocument(path: string, buffer: Buffer): ExtractedDocument {
  const kind = binaryDocumentKind(path);
  if (!kind) throw new Error(`Unsupported binary document: ${path}`);
  if (kind === "docx") return extractDocx(buffer);
  if (kind === "epub") return extractEpub(buffer);
  return extractPdf(buffer);
}
