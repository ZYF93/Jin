import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ArchNode, ArchSnapshot } from "../../../shared/ledger/types";
import { emptySnapshot } from "../arch/snapshot";
import { openSqlite } from "../db/schema";
import type { JinConfig } from "../project/config";
import { scanProject } from "../scan/scanner";
import { RagService, RagStore } from "./rag";

const roots: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "jin-rag-"));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, "src", path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return root;
}

const CONFIG: JinConfig = {
  version: 1,
  project: { name: "RAG fixture", languages: ["typescript"] },
  scan: { roots: ["src"], ignore: [] },
  approval: { mode: "single", required: 1 },
  ui: { theme: "dark", glass: "subtle" },
};

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function archNode(id: string, name: string, path: string, responsibility: string): ArchNode {
  return {
    id,
    level: "L1",
    kind: "function",
    parentId: null,
    name,
    path,
    file: path,
    symbol: "",
    responsibility,
    intentId: null,
    status: "active",
    metadata: {},
    introducedIn: "v1",
    updatedIn: "v1",
    lastTouchedIn: null,
  };
}

describe("RagService", () => {
  it("ranks the unit that owns the requested concept first", async () => {
    const root = fixture({
      "invoice.ts": [
        "/** Calculate invoice totals, tax, and line item amounts. */",
        "export function invoiceTotal(lines: readonly number[]): number {",
        "  return lines.reduce((sum, line) => sum + line, 0);",
        "}",
      ].join("\n"),
      "theme.ts": [
        "/** Resolve the active color theme. */",
        "export function resolveTheme(preference: string): string {",
        "  return preference;",
        "}",
      ].join("\n"),
    });
    const service = new RagService();
    await service.update(root, scanProject(root, CONFIG), null);

    const results = await service.search("calculate invoice tax totals", 3);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.path).toBe("src/invoice.ts");
    expect(results[0]?.score).toBeGreaterThan(0);
  });

  it("supports Chinese bigram retrieval without a tokenizer service", async () => {
    const root = fixture({
      "billing.ts": [
        "/** 发票税额计算，支持多行明细。 */",
        "export function invoiceTax(lines: readonly number[]): number {",
        "  return lines.reduce((sum, line) => sum + line, 0);",
        "}",
      ].join("\n"),
      "color.ts": '/** 主题颜色。 */\nexport const accent = "cyan";\n',
    });
    const service = new RagService();
    await service.update(root, scanProject(root, CONFIG), null);

    const results = await service.search("发票 税额", 3);
    expect(results[0]?.path).toBe("src/billing.ts");
  });

  it("expands one hop through architecture edges", async () => {
    const root = fixture({
      "invoice.ts": "/** Invoice total helper. */\nexport function invoiceTotal() { return 0; }\n",
      "report.ts":
        "/** Exporter for downstream reporting. */\nexport function exportReport() { return 0; }\n",
    });
    const snapshot: ArchSnapshot = {
      ...emptySnapshot(),
      nodes: {
        invoice: archNode("invoice", "Invoice", "src/invoice.ts", "Invoice total helper."),
        report: archNode("report", "Report", "src/report.ts", "Exporter for downstream reporting."),
      },
      edges: {
        "edge-report-invoice": {
          id: "edge-report-invoice",
          from: "report",
          to: "invoice",
          kind: "depends_on",
          metadata: {},
          introducedIn: "v1",
        },
      },
    };
    const service = new RagService();
    await service.update(root, scanProject(root, CONFIG), snapshot);

    const results = await service.search("invoice total", 4);
    expect(results[0]?.path).toBe("src/invoice.ts");
    expect(results.some((candidate) => candidate.path === "src/report.ts")).toBe(true);
  });

  it("indexes facet member responsibilities for retrieval", async () => {
    const root = fixture({
      "ledger.ts": "/** Journal primitives. */\nexport function record() { return 0; }\n",
      "report.ts": "/** Reporting export. */\nexport function build() { return 0; }\n",
    });
    const ledger = archNode("ledger", "Ledger", "src/ledger.ts", "Journal primitives.");
    const facet: ArchNode = {
      ...archNode(
        "facet-post",
        "post",
        "src/ledger.ts",
        "Posts an entry and flips the balanced flag.",
      ),
      level: "facet",
      kind: "method",
      parentId: "ledger",
    };
    const report = archNode("report", "Report", "src/report.ts", "Reporting export.");
    const snapshot: ArchSnapshot = {
      ...emptySnapshot(),
      nodes: Object.fromEntries([ledger, facet, report].map((item) => [item.id, item])),
      edges: {},
    };
    const service = new RagService();
    await service.update(root, scanProject(root, CONFIG), snapshot);

    const results = await service.search("balanced flag", 3);
    expect(results[0]?.path).toBe("src/ledger.ts");
  });

  it("persists text, vectors, and Chinese FTS tokens across service restarts", async () => {
    const root = fixture({
      "billing.ts": [
        "/** 发票税额计算，支持多行明细。 */",
        "export function invoiceTax(lines: readonly number[]): number {",
        "  return lines.reduce((sum, line) => sum + line, 0);",
        "}",
      ].join("\n"),
      "theme.ts": '/** Resolve the active color theme. */\nexport const accent = "cyan";\n',
    });
    const db = openSqlite(join(root, "index.db"));
    try {
      const store = new RagStore(db);
      const service = new RagService(store);
      await service.update(root, scanProject(root, CONFIG), null);
      expect(store.count()).toBe(2);
      expect(store.searchPaths("发票 税额")[0]).toBe("src/billing.ts");

      const restored = new RagService(store);
      restored.hydrate();
      expect(restored.size).toBe(2);
      const restoredResults = await restored.search("发票税额", 3);
      expect(restoredResults[0]?.path).toBe("src/billing.ts");
      // Persisted vectors carry their embedding-space tag.
      for (const doc of store.loadAll()) {
        expect(["bge", "feature-hash"]).toContain(doc.vectorizer);
      }
    } finally {
      db.close();
    }
  });

  it("re-embeds legacy/foreign-space vectors instead of mixing spaces", async () => {
    const root = fixture({
      "billing.ts": "/** invoice tax totals */\nexport function invoiceTax() { return 0; }\n",
    });
    const db = openSqlite(join(root, "index.db"));
    try {
      const store = new RagStore(db);
      const service = new RagService(store);
      await service.update(root, scanProject(root, CONFIG), null);
      // Simulate a row written by a BGE build (or pre-tag legacy row)
      // being read by a feature-hash build, and vice versa.
      const [doc] = store.loadAll();
      store.syncChanged(
        [{ ...doc, vectorizer: doc.vectorizer === "bge" ? "feature-hash" : "bge" }],
        [],
      );
      const restored = new RagService(store);
      restored.hydrate();
      // Search still answers (keywords) without cross-space cosine.
      expect((await restored.search("invoice tax", 3))[0]?.path).toBe("src/billing.ts");
      await restored.update(root, scanProject(root, CONFIG), null);
      const [after] = store.loadAll();
      expect(after.vectorizer).toBe(restored.vectorizerStatus().vectorizer);
    } finally {
      db.close();
    }
  });
});
