import { deflateRawSync, deflateSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { extractBinaryDocument, readZipEntries } from "./extract";
import { buildDocumentHealth, checkDocumentLinks, parseGlossary } from "./checks";

/** Minimal stored/deflated ZIP builder for fixtures. */
function zip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBuffer = Buffer.from(name, "utf8");
    const raw = Buffer.from(text, "utf8");
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    locals.push(local, nameBuffer, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);
    offset += 30 + nameBuffer.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

describe("binary document extraction (item 30)", () => {
  it("extracts DOCX headings, text and hyperlinks", () => {
    const buffer = zip({
      "word/document.xml": `<?xml version="1.0"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Guide</w:t></w:r></w:p>
          <w:p><w:r><w:t>See </w:t></w:r><w:hyperlink r:id="rId5"><w:r><w:t>the site</w:t></w:r></w:hyperlink></w:p>
          <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Install</w:t></w:r></w:p>
        </w:body></w:document>`,
      "word/_rels/document.xml.rels": `<?xml version="1.0"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId5" Target="https://example.com/docs" TargetMode="External"/>
        </Relationships>`,
      "docProps/core.xml": `<cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>My Guide</dc:title></cp:coreProperties>`,
    });
    const doc = extractBinaryDocument("guide.docx", buffer);
    expect(doc.title).toBe("My Guide");
    expect(doc.sections.map((section) => section.title)).toEqual(["Guide", "Install"]);
    expect(doc.links).toContain("https://example.com/docs");
    expect(doc.text).toContain("See");
  });

  it("extracts EPUB spine headings and links", () => {
    const buffer = zip({
      "META-INF/container.xml": `<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`,
      "OEBPS/content.opf": `<package><metadata><dc:title>Book</dc:title></metadata>
        <manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
        <spine><itemref idref="c1"/></spine></package>`,
      "OEBPS/ch1.xhtml": `<html><body><h1>Chapter One</h1><p>Hello <a href="ch2.xhtml">next</a></p></body></html>`,
    });
    const doc = extractBinaryDocument("book.epub", buffer);
    expect(doc.title).toBe("Book");
    expect(doc.sections[0]?.title).toBe("Chapter One");
    expect(doc.links).toContain("ch2.xhtml");
  });

  it("extracts PDF text, outline title and URI links", () => {
    const content = deflateSync(
      Buffer.from("BT /F1 24 Tf (Chapter 1 Start) Tj T* (Body text here) Tj ET", "latin1"),
    );
    const pdf = Buffer.concat([
      Buffer.from(
        "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R/Outlines 3 0 R>>endobj\n" +
          "3 0 obj<</Type/Outlines/First 4 0 R>>endobj\n" +
          "4 0 obj<</Title (Chapter 1 Start)/Parent 3 0 R>>endobj\n" +
          "5 0 obj<</Type/Annot/Subtype/Link/A<</S/URI/URI (https://example.com)>> >>endobj\n" +
          `6 0 obj<</Length ${content.length}/Filter/FlateDecode>>stream\n`,
        "latin1",
      ),
      content,
      Buffer.from("\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF", "latin1"),
    ]);
    const doc = extractBinaryDocument("paper.pdf", pdf);
    expect(doc.text).toContain("Body text here");
    expect(doc.links).toContain("https://example.com");
    expect(doc.sections.length).toBeGreaterThan(0);
  });

  it("skips traversal zip entries", () => {
    const entries = readZipEntries(zip({ "../evil.txt": "x", "ok.txt": "y" }));
    expect([...entries.keys()]).toEqual(["ok.txt"]);
  });
});

describe("document checks (item 30)", () => {
  it("finds broken relative links and anchors, skips external", () => {
    const broken = checkDocumentLinks(
      [
        {
          path: "docs/a.md",
          title: "A",
          text: "",
          sections: [{ title: "Intro", level: 1, line: 1 }],
          links: ["b.md", "missing.md", "#intro", "#nope", "https://example.com", "../escape.md"],
        },
        { path: "docs/b.md", title: "B", text: "", sections: [], links: [] },
      ],
      new Set(["docs/a.md", "docs/b.md"]),
    );
    expect(broken.map((item) => item.target)).toEqual(["missing.md", "#nope", "../escape.md"]);
  });

  it("reports glossary aliases and outline diffs", () => {
    const report = buildDocumentHealth({
      documents: [
        {
          path: "a.md",
          title: "A",
          text: "The JS runtime and JS again",
          sections: [{ title: "New", level: 1, line: 1 }],
          links: [],
        },
      ],
      knownFiles: new Set(["a.md"]),
      glossary: parseGlossary({ JavaScript: ["JS"] }),
      previousOutlines: new Map([["a.md", [{ title: "Old", level: 1, line: 1 }]]]),
    });
    expect(report.termIssues[0]).toMatchObject({ found: "JS", preferred: "JavaScript", count: 2 });
    expect(report.outlineDiffs[0]).toMatchObject({ added: ["New"], removed: ["Old"] });
  });
});
