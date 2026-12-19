import { describe, expect, it } from "vite-plus/test";
import {
  estimateArchitectureDesign,
  runArchitectureDesignAgent,
  type ArchitectureDesignInput,
} from "./arch-agent";
import type { ScanResult } from "./scanner";

/** A minimal structural scan: one directory, two files, an import edge. */
function scanFixture(): ScanResult {
  const files = [
    {
      path: "src/billing.ts",
      absolute: "/tmp/p/src/billing.ts",
      language: "typescript",
      lines: 20,
      symbolLocations: {},
      bytes: 100,
      imports: [] as string[],
      exports: ["charge"],
      members: [{ name: "charge", kind: "method" as const }],
      kind: "function" as const,
      title: "billing",
      responsibility: "",
    },
    {
      path: "src/router.ts",
      absolute: "/tmp/p/src/router.ts",
      language: "typescript",
      lines: 15,
      symbolLocations: {},
      bytes: 80,
      imports: ["./billing"],
      exports: ["route"],
      members: [{ name: "route", kind: "method" as const }],
      kind: "function" as const,
      title: "router",
      responsibility: "",
    },
  ];
  return {
    files,
    nodes: [
      {
        id: "mod-src",
        level: "L0",
        kind: "module",
        parentId: null,
        name: "src",
        path: "src",
        file: "",
        symbol: "",
        responsibility: "",
        intentId: null,
        status: "active",
        metadata: { origin: "scan" },
      },
      {
        id: "file-billing",
        level: "L1",
        kind: "function",
        parentId: "mod-src",
        name: "billing",
        path: "src/billing.ts",
        file: "src/billing.ts",
        symbol: "",
        responsibility: "",
        intentId: null,
        status: "active",
        metadata: { origin: "scan", scanned: true },
      },
      {
        id: "file-router",
        level: "L1",
        kind: "function",
        parentId: "mod-src",
        name: "router",
        path: "src/router.ts",
        file: "src/router.ts",
        symbol: "",
        responsibility: "",
        intentId: null,
        status: "active",
        metadata: { origin: "scan", scanned: true },
      },
    ],
    edges: [
      {
        id: "e1",
        from: "file-router",
        to: "file-billing",
        kind: "depends_on",
        metadata: { origin: "scan" },
      },
    ],
    warnings: [],
    stats: { files: 2, symbols: 0, imports: 1, nodes: 3, edges: 1, languages: { typescript: 2 } },
    scannedAt: "2026-01-01T00:00:00Z",
    manifest: {},
  };
}

/** A `complete` stub that answers each round (L0/entities/facets) with fixed JSON. */
function completeStub(answers: {
  modules?: Array<Record<string, unknown>>;
  entities?: Array<Record<string, unknown>>;
  facets?: Array<Record<string, unknown>>;
}): (system: string, user: string) => Promise<Record<string, unknown>> {
  return async (system) => {
    if (/L0 module layer/i.test(system)) return { modules: answers.modules ?? [] };
    if (/L1 entity layer/i.test(system)) return { entities: answers.entities ?? [] };
    if (/design facets/i.test(system)) return { facets: answers.facets ?? [] };
    return {};
  };
}

const baseInput = (
  complete: (s: string, u: string) => Promise<Record<string, unknown>>,
): Omit<ArchitectureDesignInput, "root" | "provider" | "scan" | "signal" | "complete"> & {
  root: string;
  provider: never;
  scan: ScanResult;
  signal: AbortSignal;
  complete: (s: string, u: string) => Promise<Record<string, unknown>>;
} => ({
  root: "/tmp/p",
  provider: {
    kind: "openai-compatible",
    baseUrl: "https://x/v1",
    model: "m",
    apiKey: "k",
  } as never,
  scan: scanFixture(),
  signal: new AbortController().signal,
  complete,
});

describe("runArchitectureDesignAgent (layered L0/L1/facets)", () => {
  it("authors L0/L1 entities/facets across three rounds and drops invented files", async () => {
    const complete = completeStub({
      modules: [
        { path: "src", name: "src", kind: "module", responsibility: "Holds billing and routing." },
      ],
      entities: [
        {
          name: "BillingService",
          kind: "service",
          responsibility: "Charges cards.",
          files: ["src/billing.ts", "src/invented.ts"],
        },
      ],
      facets: [
        {
          parent: "BillingService",
          name: "charge",
          symbol: "charge",
          kind: "method",
          file: "src/billing.ts",
          responsibility: "Issues a charge.",
        },
      ],
    });
    const result = await runArchitectureDesignAgent(baseInput(complete));

    expect(result.applied).toBe(true);
    const l0 = result.scan.nodes.find((node) => node.level === "L0" && node.path === "src");
    expect(l0?.responsibility).toBe("Holds billing and routing.");
    const billing = result.scan.nodes.find(
      (node) => node.level === "L1" && node.name === "BillingService",
    );
    expect(billing?.responsibility).toBe("Charges cards.");
    // The entity keeps only real files; the invented one is dropped from its
    // file list but the entity itself survives (it still owns a real file).
    expect(billing?.metadata.files).toEqual(["src/billing.ts"]);
    // Facet authored and parented under its L1 entity.
    const facet = result.scan.nodes.find(
      (node) => node.level === "facet" && node.name === "charge",
    );
    expect(facet?.responsibility).toBe("Issues a charge.");
    expect(facet?.parentId).toBe(billing?.id);
    // Import edge remapped onto authored nodes.
    expect(result.scan.edges.some((edge) => edge.kind === "depends_on")).toBe(true);
    // Summary reports per-layer counts.
    expect(result.summary).toMatch(/L0.*L1.*facet/);
  });

  it("fires onCommit incrementally (after L0, after each L1 module)", async () => {
    const complete = completeStub({
      modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds things." }],
      entities: [
        {
          name: "BillingService",
          kind: "service",
          responsibility: "Charges.",
          files: ["src/billing.ts"],
        },
      ],
    });
    const commits: Array<{ l0: number; l1: number; complete: boolean }> = [];
    const input = baseInput(complete);
    input.onCommit = (progress) => {
      commits.push({
        l0: progress.scan.nodes.filter((n) => n.level === "L0" && n.kind !== "system").length,
        l1: progress.scan.nodes.filter((n) => n.level === "L1").length,
        complete: progress.complete,
      });
    };
    const result = await runArchitectureDesignAgent(input);
    expect(result.applied).toBe(true);
    // At least one non-complete commit before the final complete one.
    expect(commits.length).toBeGreaterThan(1);
    expect(commits.some((c) => !c.complete && c.l0 > 0)).toBe(true);
    expect(commits[commits.length - 1].complete).toBe(true);
  });

  it("resumes: skips L0/L1 already committed in earlier scans", async () => {
    // Simulate a prior scan that committed the L0 "src" and its L1 "BillingService".
    const committed = scanFixture()
      .nodes.filter((n) => n.kind === "system" || (n.level === "L0" && n.path === "src"))
      .map((n) => ({ ...n, metadata: { ...n.metadata, semantic: true } }));
    const committedL1 = {
      id: "l1-billing",
      level: "L1" as const,
      kind: "service" as const,
      parentId: null,
      name: "BillingService",
      path: "src/billing.ts",
      file: "src/billing.ts",
      symbol: "",
      responsibility: "Charges cards.",
      intentId: null,
      status: "active" as const,
      metadata: {
        origin: "scan",
        scanned: true,
        semantic: true,
        files: ["src/billing.ts"],
        module: "src",
      },
    };
    committed.push(committedL1 as unknown as (typeof committed)[number]);
    // The L1 round answer is empty now (the entity is already committed) — it
    // must not re-author it, and the result should still carry the committed L1.
    const complete = completeStub({
      modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds things." }],
      entities: [],
    });
    const input = baseInput(complete);
    input.existingNodes = committed;
    const result = await runArchitectureDesignAgent(input);
    expect(result.applied).toBe(true);
    // The committed L1 entity survived into the final design.
    expect(result.scan.nodes.some((n) => n.name === "BillingService")).toBe(true);
  });

  it("drops an L1 entity that maps to no real file", async () => {
    const complete = completeStub({
      entities: [
        { name: "Ghost", kind: "service", responsibility: "Invented.", files: ["src/nowhere.ts"] },
      ],
    });
    const result = await runArchitectureDesignAgent(baseInput(complete));
    expect(result.applied).toBe(false);
    expect(result.scan.nodes.some((node) => node.name === "Ghost")).toBe(false);
  });

  it("drops facets whose parent L1 was not authored", async () => {
    const complete = completeStub({
      entities: [
        { name: "Router", kind: "route", responsibility: "Routes.", files: ["src/router.ts"] },
      ],
      facets: [
        // "Router" exists -> kept.
        {
          parent: "Router",
          name: "route",
          symbol: "route",
          kind: "method",
          file: "src/router.ts",
          responsibility: "Routes.",
        },
        // "BillingService" was NOT authored in this round -> dropped.
        {
          parent: "BillingService",
          name: "charge",
          symbol: "charge",
          kind: "method",
          file: "src/billing.ts",
          responsibility: "Charges.",
        },
      ],
    });
    const result = await runArchitectureDesignAgent(baseInput(complete));
    expect(result.applied).toBe(true);
    expect(result.scan.nodes.some((node) => node.level === "facet" && node.name === "route")).toBe(
      true,
    );
    expect(result.scan.nodes.some((node) => node.level === "facet" && node.name === "charge")).toBe(
      false,
    );
  });

  it("keeps the structural scan when every round yields nothing", async () => {
    const scan = scanFixture();
    const result = await runArchitectureDesignAgent({
      root: "/tmp/p",
      provider: {
        kind: "openai-compatible",
        baseUrl: "https://x/v1",
        model: "m",
        apiKey: "k",
      } as never,
      scan,
      signal: new AbortController().signal,
      complete: completeStub({}),
    });
    expect(result.applied).toBe(false);
    expect(result.scan).toBe(scan);
  });

  it("still applies a partial design when only L1 entities succeed", async () => {
    const complete = completeStub({
      entities: [
        {
          name: "Router",
          kind: "route",
          responsibility: "Routes requests.",
          files: ["src/router.ts"],
        },
      ],
    });
    const result = await runArchitectureDesignAgent(baseInput(complete));
    expect(result.applied).toBe(true);
    const router = result.scan.nodes.find((node) => node.level === "L1" && node.name === "Router");
    expect(router?.responsibility).toBe("Routes requests.");
    // System root preserved as the fallback parent.
    expect(result.scan.nodes.find((node) => node.kind === "system")).toBeDefined();
  });

  it("keeps an L1 entity that names its files via `path` instead of `files`", async () => {
    // A weaker model may emit a single `path` (or `parentPath`) instead of a
    // `files` array. The parser must still keep the entity rather than drop
    // the whole L1 layer when `files` is absent.
    const complete = completeStub({
      entities: [
        {
          name: "BillingService",
          kind: "service",
          responsibility: "Charges.",
          path: "src/billing.ts",
        },
      ],
    });
    const result = await runArchitectureDesignAgent(baseInput(complete));
    expect(result.applied).toBe(true);
    const billing = result.scan.nodes.find(
      (node) => node.level === "L1" && node.name === "BillingService",
    );
    expect(billing?.metadata.files).toEqual(["src/billing.ts"]);
  });

  it("writes L1 responsibilities in Chinese when the rules require it", async () => {
    // The rules text fixing a Chinese answer language must be honored for the
    // structured responsibility fields, not just chat replies.
    const complete = completeStub({
      entities: [
        {
          name: "BillingService",
          kind: "service",
          responsibility: "处理客户卡片的扣款并持久化账单记录。",
          files: ["src/billing.ts"],
        },
      ],
    });
    const input = baseInput(complete);
    const result = await runArchitectureDesignAgent({
      ...input,
      rules: "GLOBAL RULES:\n- 总是使用中文回答",
    });
    expect(result.applied).toBe(true);
    const billing = result.scan.nodes.find(
      (node) => node.level === "L1" && node.name === "BillingService",
    );
    expect(billing?.responsibility).toMatch(/[\u4e00-\u9fff]/);
  });

  it("supports multi-directory L0 modules/layers and wires L1 entities to them", async () => {
    const scan = scanFixture();
    scan.files.push(
      {
        path: "src/ui/Card.tsx",
        absolute: "/tmp/p/src/ui/Card.tsx",
        language: "typescript",
        lines: 20,
        symbolLocations: {},
        bytes: 120,
        imports: [],
        exports: ["Card"],
        members: [{ name: "Card", kind: "method" }],
        kind: "component",
        title: "Card",
        responsibility: "",
      },
      {
        path: "src/hooks/useCard.ts",
        absolute: "/tmp/p/src/hooks/useCard.ts",
        language: "typescript",
        lines: 15,
        symbolLocations: {},
        bytes: 90,
        imports: [],
        exports: ["useCard"],
        members: [{ name: "useCard", kind: "method" }],
        kind: "hook",
        title: "useCard",
        responsibility: "",
      },
    );
    const complete = completeStub({
      modules: [
        {
          name: "Presentation",
          kind: "layer",
          paths: ["src/ui", "src/hooks"],
          responsibility: "UI components and React hooks.",
        },
      ],
      entities: [
        {
          name: "CardFeature",
          kind: "component",
          module: "Presentation",
          responsibility: "Renders card and manages card state.",
          files: ["src/ui/Card.tsx", "src/hooks/useCard.ts"],
        },
      ],
    });
    const result = await runArchitectureDesignAgent({ ...baseInput(complete), scan });
    expect(result.applied).toBe(true);
    const l0 = result.scan.nodes.find((n) => n.level === "L0" && n.name === "Presentation");
    expect(l0?.kind).toBe("layer");
    expect(l0?.metadata.paths).toEqual(["src/ui", "src/hooks"]);
    const l1 = result.scan.nodes.find((n) => n.level === "L1" && n.name === "CardFeature");
    expect(l1?.parentId).toBe(l0?.id);
    expect(l1?.metadata.files).toEqual(["src/ui/Card.tsx", "src/hooks/useCard.ts"]);
  });

  it("attaches facets with case-insensitive parent names and preserves structural facets", async () => {
    const scan = scanFixture();
    scan.nodes.push({
      id: "struct-facet-route",
      level: "facet",
      kind: "method",
      parentId: "file-router",
      name: "route",
      path: "src/router.ts",
      file: "src/router.ts",
      symbol: "#route",
      responsibility: "",
      intentId: null,
      status: "active",
      metadata: { origin: "scan", scanned: true },
    });
    const complete = completeStub({
      modules: [{ name: "src", path: "src", kind: "module", responsibility: "Core module." }],
      entities: [
        {
          name: "BillingService",
          kind: "service",
          responsibility: "Charges cards.",
          files: ["src/billing.ts"],
        },
        {
          name: "Router",
          kind: "route",
          responsibility: "Routes requests.",
          files: ["src/router.ts"],
        },
      ],
      facets: [
        // Lowercase parent name drift should still mount under BillingService.
        {
          parent: "billingservice",
          name: "charge",
          kind: "method",
          file: "src/billing.ts",
          responsibility: "Issues a charge.",
        },
      ],
    });
    const result = await runArchitectureDesignAgent({ ...baseInput(complete), scan });
    expect(result.applied).toBe(true);
    const billing = result.scan.nodes.find((n) => n.level === "L1" && n.name === "BillingService");
    const router = result.scan.nodes.find((n) => n.level === "L1" && n.name === "Router");
    const chargeFacet = result.scan.nodes.find((n) => n.level === "facet" && n.name === "charge");
    const routeFacet = result.scan.nodes.find((n) => n.level === "facet" && n.name === "route");
    expect(chargeFacet?.parentId).toBe(billing?.id);
    expect(routeFacet?.parentId).toBe(router?.id);
  });

  it("feeds LSP symbols to L0/L1/facets and batches small projects into 3 calls", async () => {
    const calls: Array<{ system: string; user: string }> = [];
    const complete = async (system: string, user: string): Promise<Record<string, unknown>> => {
      calls.push({ system, user });
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [
            {
              name: "src",
              paths: ["src"],
              kind: "module",
              responsibility: "Core billing & routing.",
            },
          ],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        return {
          entities: [
            {
              name: "BillingService",
              kind: "service",
              module: "src",
              responsibility: "Charges cards.",
              files: ["src/billing.ts"],
            },
            {
              name: "Router",
              kind: "route",
              module: "src",
              responsibility: "Routes requests.",
              files: ["src/router.ts"],
            },
          ],
        };
      }
      if (/design facets/i.test(system)) {
        return {
          facets: [
            {
              parent: "BillingService",
              name: "charge",
              kind: "method",
              file: "src/billing.ts",
              responsibility: "Charges a card.",
            },
            {
              parent: "Router",
              name: "route",
              kind: "method",
              file: "src/router.ts",
              responsibility: "Dispatches request.",
            },
          ],
        };
      }
      return {};
    };

    const input = baseInput(complete);
    input.lspFacts = {
      servers: [{ id: "ts", server: "typescript-language-server", symbols: 2, diagnostics: 0 }],
      symbols: [
        {
          path: "src/billing.ts",
          name: "chargeCardLsp",
          kind: "method",
          detail: "(amount: number)",
        },
        { path: "src/router.ts", name: "handleRouteLsp", kind: "method", detail: "(req)" },
      ],
      diagnostics: [],
      collectedAt: "2026-01-01T00:00:00Z",
    };
    const result = await runArchitectureDesignAgent(input);
    expect(result.applied).toBe(true);
    expect(result.complete).toBe(true);
    // Exactly 3 sequential calls: L0 -> L1 (batched) -> Facets (batched).
    expect(calls).toHaveLength(3);
    expect(calls[0].user).toContain("chargeCardLsp");
    expect(calls[1].user).toContain("chargeCardLsp");
    expect(calls[2].user).toContain("chargeCardLsp");
  });
});

describe("runArchitectureDesignAgent completeness verdict (issue 10)", () => {
  it("a failed L1 round makes the design incomplete and keeps the warning", async () => {
    const complete = async (system: string): Promise<Record<string, unknown>> => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds things." }],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        const error = new Error("Provider 503 unavailable") as Error & {
          retryAfterSeconds: number;
        };
        error.retryAfterSeconds = 0.001;
        throw error;
      }
      return {};
    };
    const result = await runArchitectureDesignAgent(baseInput(complete));
    expect(result.applied).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.failedRounds.some((label) => label.startsWith("L1/"))).toBe(true);
    expect(result.warnings.join("\n")).toMatch(/503/);
  });

  it("reports batch x/y progress for L1 and facets", async () => {
    const progress: Array<{ stage: string; current: number; total: number }> = [];
    const input = baseInput(
      completeStub({
        modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds things." }],
        entities: [
          {
            name: "BillingService",
            kind: "service",
            responsibility: "Charges.",
            files: ["src/billing.ts"],
          },
        ],
        facets: [
          {
            parent: "BillingService",
            name: "charge",
            kind: "method",
            file: "src/billing.ts",
            responsibility: "Charges.",
          },
        ],
      }),
    );
    input.onProgress = (entry) => progress.push(entry);
    const result = await runArchitectureDesignAgent(input);
    expect(result.complete).toBe(true);
    expect(progress).toContainEqual(expect.objectContaining({ stage: "l1", current: 1, total: 1 }));
    expect(progress).toContainEqual(
      expect.objectContaining({ stage: "facets", current: 1, total: 1 }),
    );
  });

  it("half-finished module: committed L1 does not skip uncovered files; L0 is not re-run", async () => {
    const committed = scanFixture()
      .nodes.filter((n) => n.level === "L0" && n.path === "src")
      .map((n) => ({ ...n, metadata: { ...n.metadata, semantic: true } }));
    const committedL1 = {
      id: "l1-billing",
      level: "L1" as const,
      kind: "service" as const,
      parentId: null,
      name: "BillingService",
      path: "src/billing.ts",
      file: "src/billing.ts",
      symbol: "",
      responsibility: "Charges cards.",
      intentId: null,
      status: "active" as const,
      metadata: {
        origin: "scan",
        scanned: true,
        semantic: true,
        files: ["src/billing.ts"],
        module: "src",
      },
    };
    committed.push(committedL1 as unknown as (typeof committed)[number]);
    const systems: string[] = [];
    const users: string[] = [];
    const complete = async (system: string, user: string): Promise<Record<string, unknown>> => {
      systems.push(system);
      users.push(user);
      if (/L1 entity layer/i.test(system)) {
        return {
          entities: [
            {
              name: "Router",
              kind: "route",
              responsibility: "Routes.",
              files: ["src/router.ts"],
            },
          ],
        };
      }
      return {};
    };
    const input = baseInput(complete);
    input.existingNodes = committed;
    const result = await runArchitectureDesignAgent(input);
    // L0 layer already covers every file: no L0 round is burned again.
    expect(systems.some((system) => /L0 module layer/i.test(system))).toBe(false);
    // The uncovered router file is offered for completion; billing is not.
    const l1User = users.find((user) => user.includes("router.ts")) ?? "";
    expect(l1User).toContain("src/router.ts");
    expect(l1User).not.toContain("src/billing.ts");
    expect(result.scan.nodes.some((n) => n.name === "Router")).toBe(true);
    expect(result.scan.nodes.some((n) => n.name === "BillingService")).toBe(true);
    expect(result.complete).toBe(true);
  });

  it("large projects are batched by files, not truncated by a round cap", async () => {
    // 25 modules x 40 files used to exceed the 24-round L1 cap and stay
    // incomplete forever. Now every module gets its batch; round count
    // scales with size and only the token budget can stop the pass.
    const scan = scanFixture();
    const files = [];
    const modules = [];
    for (let m = 0; m < 25; m += 1) {
      modules.push({
        path: `mod${m}`,
        name: `mod${m}`,
        kind: "module",
        responsibility: `Module ${m}.`,
      });
      for (let f = 0; f < 40; f += 1) {
        files.push({
          path: `mod${m}/f${f}.ts`,
          absolute: `/tmp/p/mod${m}/f${f}.ts`,
          language: "typescript",
          lines: 1,
          symbolLocations: {},
          bytes: 10,
          imports: [] as string[],
          exports: [`x${f}`],
          members: [] as Array<{ name: string; kind: "method" }>,
          kind: "function" as const,
          title: `f${f}`,
          responsibility: "",
        });
      }
    }
    scan.files = files as typeof scan.files;
    const input = baseInput(completeStub({ modules, entities: [] }));
    input.scan = scan;
    const result = await runArchitectureDesignAgent(input);
    expect(result.pending.l1Files).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.complete).toBe(true);
  });

  it("token budget stops the pass, keeps progress, and queues the rest as pending", async () => {
    const scan = scanFixture();
    scan.files = Array.from({ length: 120 }, (_, i) => ({
      path: `src/f${i}.ts`,
      absolute: `/tmp/p/src/f${i}.ts`,
      language: "typescript",
      lines: 1,
      symbolLocations: {},
      bytes: 10,
      imports: [] as string[],
      exports: ["x"],
      members: [] as Array<{ name: string; kind: "method" }>,
      kind: "function" as const,
      title: `f${i}`,
      responsibility: "",
    })) as typeof scan.files;
    const complete = async (
      system: string,
      _user: string,
      options?: { onUsage?: (u: { promptTokens: number; completionTokens: number }) => void },
    ): Promise<Record<string, unknown>> => {
      options?.onUsage?.({ promptTokens: 4000, completionTokens: 1000 });
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ path: "src", name: "src", kind: "module", responsibility: "All." }],
        };
      }
      return { entities: [] };
    };
    const input = baseInput(complete as never);
    input.scan = scan;
    input.tokenBudget = 12_000;
    const result = await runArchitectureDesignAgent(input);
    expect(result.budgetExhausted).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.tokensUsed).toBeGreaterThanOrEqual(12_000);
    expect(result.pending.l1Files.length).toBeGreaterThan(0);
    expect(result.warnings.join("\n")).toMatch(/budget exhausted/);
    // Honest completeness: partial is never labelled complete.
    expect(result.truncated).toBe(true);
  });

  it("failed L1 batch splits smaller and retries carry failure context", async () => {
    const scan = scanFixture();
    scan.files = Array.from({ length: 40 }, (_, i) => ({
      path: `src/f${i}.ts`,
      absolute: `/tmp/p/src/f${i}.ts`,
      language: "typescript",
      lines: 1,
      symbolLocations: {},
      bytes: 10,
      imports: [] as string[],
      exports: ["x"],
      members: [] as Array<{ name: string; kind: "method" }>,
      kind: "function" as const,
      title: `f${i}`,
      responsibility: "",
    })) as typeof scan.files;
    const users: string[] = [];
    let l1Calls = 0;
    const complete = async (system: string, user: string): Promise<Record<string, unknown>> => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ path: "src", name: "src", kind: "module", responsibility: "All." }],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        l1Calls += 1;
        users.push(user);
        // The full 40-file batch always fails; split halves succeed.
        if (user.includes("src/f39.ts") && user.includes("src/f0.ts")) {
          const error = new Error("Provider 503 batch too large") as Error & {
            retryAfterSeconds: number;
          };
          error.retryAfterSeconds = 0.001;
          throw error;
        }
        return { entities: [] };
      }
      return {};
    };
    const input = baseInput(complete);
    input.scan = scan;
    const result = await runArchitectureDesignAgent(input);
    expect(result.pending.l1Files).toEqual([]);
    expect(result.complete).toBe(true);
    expect(l1Calls).toBeGreaterThan(3);
    // Retry prompts carry the previous failure instead of resending blindly.
    expect(users.some((user) => user.includes("Previous attempt failed"))).toBe(true);
  });

  it("sparse-fact files get a bounded read-only snippet in the L1 prompt", async () => {
    const users: string[] = [];
    const complete = async (system: string, user: string): Promise<Record<string, unknown>> => {
      users.push(user);
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ path: "src", name: "src", kind: "module", responsibility: "All." }],
        };
      }
      return { entities: [] };
    };
    const scan = scanFixture();
    scan.files = scan.files.map((file) => ({ ...file, exports: [], members: [] }));
    const input = baseInput(complete);
    input.scan = scan;
    const readPaths: string[] = [];
    input.readSnippet = (path) => {
      readPaths.push(path);
      return `// snippet of ${path}`;
    };
    await runArchitectureDesignAgent(input);
    expect(readPaths).toContain("src/billing.ts");
    expect(users.join("\n")).toContain("// snippet of src/billing.ts");
  });

  it("estimate scales with project size", () => {
    const small = estimateArchitectureDesign(scanFixture());
    const scan = scanFixture();
    scan.files = Array.from({ length: 1000 }, (_, i) => ({
      ...scan.files[0],
      path: `src/f${i}.ts`,
    })) as typeof scan.files;
    const large = estimateArchitectureDesign(scan);
    expect(large.l1Rounds).toBe(25);
    expect(large.estimatedTokens).toBeGreaterThan(small.estimatedTokens * 5);
  });

  it("resume after budget exhaustion only calls the model for pending work", async () => {
    // 120 files = 3 L1 batches. Pass 1 budget covers L0 + first L1 batch,
    // then exhausts: batches 2-3 and facets stay pending. Pass 2 (the
    // retry) must make ZERO model calls for finished work: no L0 round,
    // no L1 prompt containing batch-1 files, facets only for entities
    // that still lack them.
    const scan = scanFixture();
    scan.files = Array.from({ length: 120 }, (_, i) => ({
      path: `src/f${i}.ts`,
      absolute: `/tmp/p/src/f${i}.ts`,
      language: "typescript",
      lines: 1,
      symbolLocations: {},
      bytes: 10,
      imports: [] as string[],
      exports: ["x"],
      members: [{ name: "run", kind: "method" as const }],
      kind: "function" as const,
      title: `f${i}`,
      responsibility: "",
    })) as typeof scan.files;
    const makeComplete =
      (log: Array<{ system: string; user: string }>) =>
      async (
        system: string,
        user: string,
        options?: { onUsage?: (u: { promptTokens: number; completionTokens: number }) => void },
      ): Promise<Record<string, unknown>> => {
        log.push({ system, user });
        options?.onUsage?.({ promptTokens: 4000, completionTokens: 1000 });
        if (/L0 module layer/i.test(system)) {
          return {
            modules: [{ path: "src", name: "src", kind: "module", responsibility: "All." }],
          };
        }
        if (/L1 entity layer/i.test(system)) {
          const files = [...new Set(user.match(/src\/f\d+\.ts/g) ?? [])];
          const first = files[0] ?? "src/f0.ts";
          return {
            entities: [
              {
                name: `Entity-${first}`,
                kind: "service",
                responsibility: "Does things.",
                module: "src",
                files,
              },
            ],
          };
        }
        if (/design facets/i.test(system)) {
          const names = [...new Set(user.match(/Entity-src\/f\d+\.ts/g) ?? [])];
          return {
            facets: names.map((name) => ({
              parent: name,
              name: "run",
              kind: "method",
              responsibility: "Runs.",
            })),
          };
        }
        return {};
      };

    const pass1Log: Array<{ system: string; user: string }> = [];
    const input1 = baseInput(makeComplete(pass1Log) as never);
    input1.scan = scan;
    input1.tokenBudget = 9_000;
    const commits: Array<{ designed: unknown[]; attempted: unknown; pending: unknown }> = [];
    input1.onCommit = (progress) => {
      commits.push({
        designed: progress.designed,
        attempted: progress.attempted,
        pending: progress.pending,
      });
    };
    const pass1 = await runArchitectureDesignAgent(input1);
    expect(pass1.budgetExhausted).toBe(true);
    expect(pass1.complete).toBe(false);
    expect(pass1.pending.l1Files.length).toBe(80);
    expect(pass1.pending.facetEntities.length).toBe(1);
    // Incremental commits carried the attempted record for checkpointing.
    expect(commits.length).toBeGreaterThan(0);

    const pass2Log: Array<{ system: string; user: string }> = [];
    const input2 = baseInput(makeComplete(pass2Log) as never);
    input2.scan = scan;
    input2.existingNodes = pass1.designed;
    input2.attempted = pass1.attempted;
    const pass2 = await runArchitectureDesignAgent(input2);
    expect(pass2.complete).toBe(true);
    expect(pass2.pending).toEqual({ l1Files: [], facetEntities: [] });
    // Zero calls for finished work: L0 never re-authored, batch-1 files
    // never re-offered in an L1 prompt.
    expect(pass2Log.some((call) => /L0 module layer/i.test(call.system))).toBe(false);
    const l1Users = pass2Log
      .filter((call) => /L1 entity layer/i.test(call.system))
      .map((call) => call.user);
    expect(l1Users.length).toBe(2);
    expect(l1Users.join("\n")).not.toContain("src/f0.ts");
    expect(l1Users.join("\n")).toContain("src/f119.ts");

    // Pass 3 (manual rescan of a finished design): nothing left to author,
    // so the model is not called at all — attempted batches stay done even
    // though pass 2's entities claimed every file.
    const pass3Log: Array<{ system: string; user: string }> = [];
    const input3 = baseInput(makeComplete(pass3Log) as never);
    input3.scan = scan;
    input3.existingNodes = pass2.designed;
    input3.attempted = pass2.attempted;
    const pass3 = await runArchitectureDesignAgent(input3);
    expect(pass3.complete).toBe(true);
    expect(pass3Log).toEqual([]);
  });
});
