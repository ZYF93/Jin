import { describe, expect, it } from "vite-plus/test";
import {
  buildL0InputText,
  buildLspFactSlices,
  estimateArchitectureDesign,
  estimateFacetOutputTokens,
  estimateLspFeedTokens,
  estimateTextTokens,
  facetOutputBudget,
  planFacetBatches,
  planL0Input,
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
    // L0 was empty too: no directory fallback, honest block; the invented
    // L1 entity is still dropped (zero downstream calls).
    expect(result.designed.some((node) => node.level === "L0")).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.scan.nodes.some((node) => node.name === "Ghost")).toBe(false);
  });

  it("drops facets whose parent L1 was not authored", async () => {
    const complete = completeStub({
      modules: [{ path: "src", name: "src", kind: "module", responsibility: "Core." }],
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

  it("blocks honestly with no directory fallback when L0 yields nothing", async () => {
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
    expect(result.complete).toBe(false);
    expect(result.designed).toEqual([]);
    expect(result.pending.l1Files).toEqual(
      expect.arrayContaining(["src/billing.ts", "src/router.ts"]),
    );
  });

  it("still applies a partial design when only L1 entities succeed", async () => {
    const complete = completeStub({
      modules: [{ path: "src", name: "src", kind: "module", responsibility: "Core." }],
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
      modules: [{ path: "src", name: "src", kind: "module", responsibility: "Core." }],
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
      modules: [{ path: "src", name: "src", kind: "module", responsibility: "Core." }],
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

describe("L0 tolerance, retry, LSP feeding and honest block (no fallback)", () => {
  it("accepts shape drift: trailing slash, directories/description aliases, map form", async () => {
    const complete = async (system: string) => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: {
            core: { directories: ["src/"], description: "Billing and routing." },
          },
        } as never;
      }
      if (/L1 entity layer/i.test(system)) return { entities: [] };
      return { facets: [] };
    };
    const result = await runArchitectureDesignAgent(baseInput(complete as never));
    const l0 = result.designed.find((node) => node.level === "L0");
    expect(l0?.name).toBe("core");
    expect(l0?.path).toBe("src");
    expect(l0?.responsibility).toBe("Billing and routing.");
    expect(result.l0LspSlices).toBe(1);
  });

  it("retries with compact layout when first L0 answer has empty modules", async () => {
    let l0Calls = 0;
    const l0Users: string[] = [];
    const complete = async (system: string, user: string) => {
      if (/L0 module layer/i.test(system)) {
        l0Calls += 1;
        l0Users.push(user);
        if (l0Calls === 1) return { modules: [] };
        return {
          modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "Core." }],
        };
      }
      if (/L1 entity layer/i.test(system)) return { entities: [] };
      return { facets: [] };
    };
    const result = await runArchitectureDesignAgent(baseInput(complete as never));
    expect(l0Calls).toBe(2);
    // Retry prompt carries the drop diagnostics.
    expect(l0Users[1]).toContain("src/ (2 files)");
    expect(result.designed.some((node) => node.level === "L0" && node.name === "src")).toBe(true);
    expect(result.l0LspSlices).toBe(1);
    expect(result.warnings.join("\n")).toMatch(/缩小布局.*重试后成功/);
  });

  it("blocks with zero modules and zero downstream calls when L0 never yields usable modules", async () => {
    let l0Calls = 0;
    const systems: string[] = [];
    const complete = async (system: string) => {
      systems.push(system);
      if (/L0 module layer/i.test(system)) {
        l0Calls += 1;
        // Invented paths only: every module is filtered out.
        return {
          modules: [
            { name: "nope", kind: "module", paths: ["does/not/exist"], responsibility: "X." },
          ],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        return {
          entities: [
            {
              name: "BillingService",
              kind: "service",
              responsibility: "Charges.",
              files: ["src/billing.ts"],
            },
          ],
        };
      }
      return { facets: [] };
    };
    const result = await runArchitectureDesignAgent(baseInput(complete as never));
    expect(l0Calls).toBe(3);
    expect(result.complete).toBe(false);
    expect(result.failedRounds).toContain("L0");
    // No directory fallback: zero L0 modules are invented.
    expect(result.designed.some((node) => node.level === "L0")).toBe(false);
    expect(result.warnings.join("\n")).toMatch(/不生成目录兜底/);
    // Hard gate: no usable model L0 => zero L1/facet work, files pending.
    expect(result.designed.some((node) => node.level === "L1")).toBe(false);
    expect(result.pending.l1Files).toEqual(
      expect.arrayContaining(["src/billing.ts", "src/router.ts"]),
    );
    expect(result.modelCalls).toBe(3);
    expect(systems.every((system) => /L0 module layer/i.test(system))).toBe(true);
    expect(result.l0AttemptLog?.join("\n")).toMatch(/paths-filtered/);
    const warning = result.warnings.join("\n");
    expect(warning).toMatch(/L0 模型轮次未产出可用模块（尝试 3 次/);
    expect(warning).toMatch(/路径不在项目目录被过滤 1 个/);
    expect(warning).toMatch(/scan blocked at L0/);
    expect(warning).toMatch(/L1\/facet 调用 0 次/);
  });

  it("keeps a module with missing responsibility as degraded, not dropped", async () => {
    const complete = async (system: string) => {
      if (/L0 module layer/i.test(system)) {
        return { modules: [{ name: "src", kind: "module", paths: ["src"] }] };
      }
      if (/L1 entity layer/i.test(system)) return { entities: [] };
      return { facets: [] };
    };
    const result = await runArchitectureDesignAgent(baseInput(complete as never));
    const l0 = result.designed.find((node) => node.level === "L0");
    expect(l0).toBeDefined();
    expect(l0?.metadata.responsibilityMissing).toBe(true);
    expect(l0?.metadata.semantic).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.warnings.join("\n")).toMatch(/缺少职责说明/);
  });

  it("handles root-level files via the '.' module", async () => {
    const input = baseInput((async (system: string) => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ name: "root", kind: "module", paths: ["."], responsibility: "Root files." }],
        };
      }
      if (/L1 entity layer/i.test(system)) return { entities: [] };
      return { facets: [] };
    }) as never);
    input.scan = {
      ...scanFixture(),
      files: scanFixture().files.map((file) => ({
        ...file,
        path: file.path.replace("src/", ""),
      })),
    };
    const result = await runArchitectureDesignAgent(input);
    const l0 = result.designed.find((node) => node.level === "L0");
    expect(l0?.path).toBe(".");
    expect(result.l0LspSlices).toBe(1);
  });

  const bigScan = (dirs: number) => {
    const base = scanFixture();
    const files = [];
    for (let d = 0; d < dirs; d += 1) {
      for (let f = 0; f < 2; f += 1) {
        files.push({
          ...base.files[0],
          path: `pkg${d}/file${f}.ts`,
          exports: Array.from(
            { length: 6 },
            (_, i) => `exportSymbol${d}_${f}_${i}WithLongPaddingName`,
          ),
          imports: [`../pkg${(d + 1) % dirs}/file0`],
          members: [{ name: `member${d}_${f}`, kind: "method" as const }],
        });
      }
    }
    return { ...base, files };
  };

  it("slices LSP facts by directory in order, complete and bounded", () => {
    const scan = bigScan(30);
    const slices = buildLspFactSlices(scan as never, undefined, undefined, 2_000);
    expect(slices.length).toBeGreaterThan(1);
    for (const slice of slices) expect(slice.length).toBeLessThanOrEqual(2_000);
    const joined = slices.join("\n");
    for (let d = 0; d < 30; d += 1) expect(joined).toContain(`pkg${d}/file0.ts`);
    // Order preserved: pkg0 appears before pkg29.
    expect(joined.indexOf("pkg0/")).toBeLessThan(joined.indexOf("pkg29/"));
    // Multi-turn estimate exceeds the single-message fact cost (history resend).
    const factChars = slices.reduce((n, x) => n + x.length, 0);
    expect(estimateLspFeedTokens(slices, 1_000)).toBeGreaterThan(Math.ceil(factChars / 3));
    // Small project: one slice, no slicing for its own sake.
    expect(buildLspFactSlices(scanFixture(), undefined)).toHaveLength(1);
  });

  it("feeds LSP slices over multiple messages, ack-only middle turns, L0 in final", async () => {
    const scan = bigScan(100);
    const histories: Array<Array<{ role: string; content: string }>> = [];
    const maxTokensSeen: Array<number | undefined> = [];
    const completeChat = async (
      messages: Array<{ role: string; content: string }>,
      options?: { maxTokens?: number; json?: boolean },
    ): Promise<string> => {
      histories.push(messages.map((m) => ({ role: m.role, content: String(m.content) })));
      maxTokensSeen.push(options?.maxTokens);
      if (!options?.json) return `ACK ${histories.length}`;
      return JSON.stringify({
        modules: [
          {
            name: "all",
            kind: "module",
            paths: Array.from({ length: 100 }, (_, d) => `pkg${d}`),
            responsibility: "Everything.",
          },
        ],
      });
    };
    const result = await runArchitectureDesignAgent({
      ...baseInput(completeStub({ entities: [], facets: [] })),
      provider: {
        kind: "openai-compatible",
        baseUrl: "https://x/v1",
        model: "m",
        apiKey: "k",
        contextWindow: 1_500,
      } as never,
      scan: scan as never,
      completeChat: completeChat as never,
    });
    // Tiny context: even the coarsest level overflows 60%, so it slices.
    expect(result.l0InputLevel).toBe(4);
    expect(result.l0LspSlices).toBeGreaterThanOrEqual(2);
    expect(histories.length).toBe(result.l0LspSlices);
    // Middle turns are ack-only with tiny output budget.
    expect(maxTokensSeen.slice(0, -1).every((n) => n === 200)).toBe(true);
    // History accumulates: second call still carries the first slice + ack.
    expect(histories[1].some((m) => m.content.includes("pkg0/"))).toBe(true);
    expect(histories[1].some((m) => m.role === "assistant" && m.content.startsWith("ACK"))).toBe(
      true,
    );
    // Final message carries the last slice and asks for L0 from ALL slices.
    const finalUser =
      histories[histories.length - 1][histories[histories.length - 1].length - 1]?.content ?? "";
    expect(finalUser).toContain("pkg99/");
    expect(finalUser).toContain("ALL LSP slices");
    expect(result.designed.some((node) => node.level === "L0" && node.name === "all")).toBe(true);
    expect(result.l0AttemptLog?.join("\n")).toMatch(/分 \d+ 片喂入/);
  });

  it("stops before feeding when the multi-turn estimate exceeds the budget", async () => {
    const scan = bigScan(100);
    let chatCalls = 0;
    const result = await runArchitectureDesignAgent({
      ...baseInput(completeStub({})),
      provider: {
        kind: "openai-compatible",
        baseUrl: "https://x/v1",
        model: "m",
        apiKey: "k",
        contextWindow: 1_500,
      } as never,
      scan: scan as never,
      tokenBudget: 1_000,
      completeChat: (async () => {
        chatCalls += 1;
        return "ACK";
      }) as never,
    });
    expect(chatCalls).toBe(0);
    expect(result.modelCalls).toBe(0);
    expect(result.complete).toBe(false);
    expect(result.budgetExhausted).toBe(true);
    expect(result.designed.some((node) => node.level === "L0")).toBe(false);
    expect(result.pending.l1Files.length).toBe(200);
    expect(result.warnings.join("\n")).toMatch(/budget-exhausted|预算/);
  });
});

describe("L0 input levels: full first, gradual degradation, single message first", () => {
  const scanOf = (dirs: number, perDir = 2) => {
    const base = scanFixture();
    const files = [];
    for (let d = 0; d < dirs; d += 1) {
      for (let f = 0; f < perDir; f += 1) {
        files.push({
          ...base.files[0],
          path: `pkg${d}/file${f}.ts`,
          exports: Array.from(
            { length: 6 },
            (_, i) => `exportSymbol${d}_${f}_${i}WithLongPaddingName`,
          ),
          imports: [`../pkg${(d + 1) % dirs}/file0`],
          members: [{ name: `member${d}_${f}`, kind: "method" as const }],
        });
      }
      files.push({ ...base.files[0], path: `pkg${d}/file0.test.ts`, exports: ["testOnlySymbol"] });
    }
    return { ...base, files } as never;
  };

  it("prefers full facts in a single message when they fit the threshold", () => {
    const plan = planL0Input(scanOf(100), undefined, {
      contextWindow: 200_000,
      intent: "README: intent here",
    });
    expect(plan.level).toBe(0);
    expect(plan.slices).toHaveLength(1);
    expect(plan.text).toContain("members:");
    expect(plan.text).toContain("README: intent here");
    // Test files excluded from facts, counted in the header only.
    expect(plan.text).not.toContain("testOnlySymbol");
    expect(plan.text).toContain("1 test files omitted");
    expect(plan.contextWindowAssumed).toBe(false);
  });

  it("degrades one level at a time, choosing the first level that fits", () => {
    const scan = scanOf(100);
    const est = ([0, 1, 2, 3, 4] as const).map(
      (l) => estimateTextTokens(buildL0InputText(scan, undefined, l)) + Math.ceil(2_000 / 3),
    );
    expect(est[1]).toBeLessThan(est[0]);
    expect(est[4]).toBeLessThan(est[3]);
    // Context sized so level 1 exactly fits but level 0 does not.
    const ctx1 = Math.ceil(est[1] / 0.6);
    const plan1 = planL0Input(scan, undefined, { contextWindow: ctx1 });
    expect(plan1.level).toBe(1);
    expect(plan1.slices).toHaveLength(1);
    expect(plan1.text).not.toContain("members:");
    expect(plan1.text).toContain("imports:");
    // Context sized for level 3 (many files per directory, where aggregation
    // actually shrinks): directory aggregation, still single message.
    const wide = scanOf(10, 20);
    const estWide3 =
      estimateTextTokens(buildL0InputText(wide, undefined, 3, undefined, "README: keep me")) +
      Math.ceil(2_000 / 3);
    const ctx3 = Math.ceil(estWide3 / 0.6);
    const plan3 = planL0Input(wide, undefined, { contextWindow: ctx3, intent: "README: keep me" });
    expect(plan3.level).toBe(3);
    expect(plan3.slices).toHaveLength(1);
    expect(plan3.text).toContain("representative:");
    expect(plan3.text).toContain("depends-on:");
    expect(plan3.text).toContain("README: keep me");
  });

  it("slices only when even the coarsest level overflows, sized by threshold", () => {
    const plan = planL0Input(scanOf(100), undefined, { contextWindow: 1_500 });
    expect(plan.level).toBe(4);
    expect(plan.slices.length).toBeGreaterThan(1);
    expect(plan.thresholdTokens).toBe(900);
  });

  it("uses preset context when known and a flagged conservative default otherwise", () => {
    const preset = planL0Input(scanFixture(), undefined, { model: "gpt-5" });
    expect(preset.contextWindow).toBe(400_000);
    expect(preset.contextWindowAssumed).toBe(false);
    const assumed = planL0Input(scanFixture(), undefined, { model: "unknown-model-xyz" });
    expect(assumed.contextWindow).toBe(32_768);
    expect(assumed.contextWindowAssumed).toBe(true);
  });

  it("estimate reports the chosen L0 level and context", () => {
    const est = estimateArchitectureDesign(scanOf(100), { contextWindow: 200_000 });
    expect(est.l0Level).toBe(0);
    expect(est.l0Slices).toBe(1);
    expect(est.l0ContextWindow).toBe(200_000);
    expect(est.l0EstimatedTokens).toBeGreaterThan(0);
  });

  it("retries one level down after a truncated/invalid L0 answer", async () => {
    let jsonCalls = 0;
    const completeChat = async (
      _messages: Array<{ role: string; content: string }>,
      options?: { json?: boolean },
    ): Promise<string> => {
      if (!options?.json) return "ACK";
      jsonCalls += 1;
      if (jsonCalls === 1) return "not json at all";
      return JSON.stringify({
        modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "Core." }],
      });
    };
    const result = await runArchitectureDesignAgent({
      ...baseInput(completeStub({ entities: [], facets: [] })),
      provider: {
        kind: "openai-compatible",
        baseUrl: "https://x/v1",
        model: "m",
        apiKey: "k",
        contextWindow: 200_000,
      } as never,
      completeChat: completeChat as never,
    });
    expect(jsonCalls).toBe(2);
    expect(result.l0InputLevel).toBe(1);
    expect(result.designed.some((node) => node.level === "L0" && node.name === "src")).toBe(true);
    expect(result.l0AttemptLog?.join("\n")).toMatch(/L0 输入等级 1/);
  });
});

describe("L1 revises L0 automatically; normal scan runs to completion", () => {
  it("applies a split revision without approval and audits it", async () => {
    const complete = async (system: string) => {
      if (/L0 module layer/i.test(system))
        return {
          modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "All." }],
        };
      if (/L1 entity layer/i.test(system))
        return {
          entities: [
            {
              name: "Billing",
              kind: "service",
              responsibility: "Charges.",
              module: "src",
              files: ["src/billing.ts"],
            },
          ],
          l0Revisions: [
            {
              replaces: ["src"],
              modules: [
                {
                  name: "billing-core",
                  kind: "module",
                  paths: ["src"],
                  responsibility: "Billing and routing core.",
                },
              ],
              reason: "src is really the billing core, not a generic bucket",
              evidence: "src/billing.ts exports charge",
            },
          ],
        };
      return {
        facets: [
          {
            parent: "Billing",
            name: "charge",
            kind: "method",
            file: "src/billing.ts",
            responsibility: "Charges.",
          },
        ],
      };
    };
    const result = await runArchitectureDesignAgent(baseInput(complete as never));
    expect(result.complete).toBe(true);
    const l0 = result.designed.filter((n) => n.level === "L0");
    expect(l0.map((n) => n.name)).toEqual(["billing-core"]);
    expect(l0[0].metadata.l0Revision).toMatchObject({ replaces: ["src"], batch: "src" });
    expect(result.l0Revisions?.join("\n")).toMatch(/src → billing-core/);
    expect(result.warnings.join("\n")).toMatch(/模型自动应用，无需审批/);
    // L1 entity remapped to the revised module.
    expect(result.designed.find((n) => n.name === "Billing")?.metadata.module).toBe("billing-core");
  });

  it("keeps original L0 when a revision would drop coverage or is invalid", async () => {
    const complete = async (system: string) => {
      if (/L0 module layer/i.test(system))
        return {
          modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "All." }],
        };
      if (/L1 entity layer/i.test(system))
        return {
          entities: [],
          l0Revisions: [
            {
              replaces: ["src"],
              modules: [
                { name: "nope", kind: "module", paths: ["does/not/exist"], responsibility: "X." },
              ],
              reason: "bad paths",
              evidence: "none",
            },
          ],
        };
      return { facets: [] };
    };
    const result = await runArchitectureDesignAgent(baseInput(complete as never));
    expect(result.designed.filter((n) => n.level === "L0").map((n) => n.name)).toEqual(["src"]);
    expect(result.l0Revisions).toEqual([]);
    expect(result.warnings.join("\n")).toMatch(/回修 L0 提议未应用.*保留原 L0/);
  });

  it("normal scan completes L0→L1→facets with no blocking state", async () => {
    const result = await runArchitectureDesignAgent(
      baseInput(
        completeStub({
          modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "Core." }],
          entities: [
            {
              name: "Billing",
              kind: "service",
              responsibility: "Charges.",
              module: "src",
              files: ["src/billing.ts"],
            },
          ],
          facets: [
            {
              parent: "Billing",
              name: "charge",
              kind: "method",
              file: "src/billing.ts",
              responsibility: "Charges.",
            },
          ],
        }),
      ),
    );
    expect(result.complete).toBe(true);
    expect(result.pending).toEqual({ l1Files: [], facetEntities: [] });
    expect(result.budgetExhausted).toBe(false);
    expect(result.failedRounds).toEqual([]);
  });

  it("empty scan stops with zero model calls", async () => {
    let calls = 0;
    const complete = async () => {
      calls += 1;
      return {};
    };
    const scan = scanFixture();
    scan.files = [];
    scan.discoveredExtensions = { ".png": 2 };
    const result = await runArchitectureDesignAgent({ ...baseInput(complete), scan });
    expect(calls).toBe(0);
    expect(result.modelCalls).toBe(0);
    expect(result.applied).toBe(false);
    expect(result.warnings.join("\n")).toMatch(/没有可扫描文件.*\.png×2/);
  });

  it("designs a document project and corrects near-miss paths", async () => {
    const scan = scanFixture();
    scan.files = [
      {
        path: "大纲.md",
        absolute: "/tmp/p/大纲.md",
        language: "markdown",
        lines: 10,
        symbolLocations: {},
        bytes: 100,
        imports: ["./第一卷细纲.md"],
        exports: ["十卷规划"],
        members: [{ name: "十卷规划", kind: "section" as const, line: 3 }],
        kind: "document" as const,
        title: "大纲",
        responsibility: "",
      },
      {
        path: "正文/第1章.md",
        absolute: "/tmp/p/正文/第1章.md",
        language: "markdown",
        lines: 20,
        symbolLocations: {},
        bytes: 200,
        imports: [],
        exports: ["醒来"],
        members: [{ name: "醒来", kind: "section" as const, line: 3 }],
        kind: "document" as const,
        title: "第1章",
        responsibility: "",
      },
    ];
    const result = await runArchitectureDesignAgent({
      ...baseInput(
        completeStub({
          // Model answers with a file path for the root module and a bare
          // filename for the entity: both unambiguous, both corrected.
          modules: [
            {
              name: "全书",
              kind: "domain",
              paths: ["大纲.md", "正文/第1章.md"],
              responsibility: "小说整体结构。",
            },
          ],
          entities: [
            {
              name: "大纲",
              kind: "document",
              responsibility: "十卷规划。",
              module: "全书",
              files: ["大纲.md"],
            },
          ],
          facets: [
            {
              parent: "大纲",
              name: "十卷规划",
              kind: "section",
              file: "大纲.md",
              responsibility: "卷目安排。",
            },
          ],
        }),
      ),
      scan,
    });
    expect(result.applied).toBe(true);
    expect(result.designed.find((n) => n.level === "L1")?.kind).toBe("document");
    expect(result.designed.find((n) => n.level === "facet")?.kind).toBe("section");
  });
});

describe("A批: single-owner files, facet budget/dedup, truncation split", () => {
  const fileOf = (path: string, member: string) => ({
    path,
    absolute: `/tmp/p/${path}`,
    language: "typescript",
    lines: 10,
    symbolLocations: {},
    bytes: 50,
    imports: [] as string[],
    exports: [member],
    members: [{ name: member, kind: "method" as const }],
    kind: "function" as const,
    title: path,
    responsibility: "",
  });

  it("assigns a file to one module by longest prefix and de-dups entity file sets", async () => {
    const scan = scanFixture();
    scan.files = [
      fileOf("src/a.ts", "a"),
      fileOf("src/billing/charge.ts", "charge"),
      fileOf("src/billing/refund.ts", "refund"),
    ] as typeof scan.files;
    const l1Users: string[] = [];
    const complete = async (system: string, user: string): Promise<Record<string, unknown>> => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [
            { name: "src", kind: "module", paths: ["src"], responsibility: "All src." },
            {
              name: "billing",
              kind: "module",
              paths: ["src/billing"],
              responsibility: "Billing.",
            },
          ],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        l1Users.push(user);
        return {
          entities: [
            {
              name: "BillingService",
              kind: "service",
              responsibility: "Charges and refunds.",
              module: "billing",
              files: ["src/billing/charge.ts", "src/billing/refund.ts"],
            },
            {
              // Identical file set: duplicate entity, dropped.
              name: "BillingDuplicate",
              kind: "service",
              responsibility: "Same files again.",
              module: "billing",
              files: ["src/billing/refund.ts", "src/billing/charge.ts"],
            },
            {
              // Overlapping claim: charge.ts already owned, stripped.
              name: "SrcThing",
              kind: "module",
              responsibility: "Src misc.",
              module: "src",
              files: ["src/a.ts", "src/billing/charge.ts"],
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
              file: "src/billing/charge.ts",
              responsibility: "Charges.",
            },
            {
              // Same (file, member) under another parent: one facet only.
              parent: "SrcThing",
              name: "charge",
              kind: "method",
              file: "src/billing/charge.ts",
              responsibility: "Charges again.",
            },
          ],
        };
      }
      return {};
    };
    const input = baseInput(complete);
    input.scan = scan;
    const result = await runArchitectureDesignAgent(input);
    // Nested file offered to L1 exactly once (not once per covering module).
    const chargeMentions =
      l1Users.join("\n").split("src/billing/charge.ts [typescript]").length - 1;
    expect(chargeMentions).toBe(1);
    const l1 = result.designed.filter((n) => n.level === "L1");
    expect(l1.map((n) => n.name).sort()).toEqual(["BillingService", "SrcThing"]);
    expect(l1.find((n) => n.name === "SrcThing")?.metadata.files).toEqual(["src/a.ts"]);
    const chargeFacets = result.designed.filter((n) => n.level === "facet" && n.name === "charge");
    expect(chargeFacets).toHaveLength(1);
    expect(result.complete).toBe(true);
  });

  it("plans facet batches by output budget, not entity count", () => {
    const heavy = Array.from({ length: 6 }, (_, i) => ({ name: `E${i}`, memberCount: 12 }));
    // 12 members ≈ 1010 output tokens; a 4k maxTokens budget fits 3.
    expect(estimateFacetOutputTokens(12)).toBe(1010);
    expect(planFacetBatches(heavy, facetOutputBudget(4000)).map((b) => b.length)).toEqual([3, 3]);
    const light = Array.from({ length: 30 }, (_, i) => ({ name: `L${i}`, memberCount: 1 }));
    // Member-light entities pack denser, bounded by the entity cap.
    expect(planFacetBatches(light, facetOutputBudget(16000)).map((b) => b.length)).toEqual([24, 6]);
    // A single over-budget entity goes alone instead of being dropped.
    expect(planFacetBatches([{ name: "Huge", memberCount: 100 }], 3400)).toHaveLength(1);
  });

  it("splits an L1 batch on output truncation instead of retrying the same size", async () => {
    const scan = scanFixture();
    scan.files = Array.from({ length: 8 }, (_, i) => fileOf(`src/f${i}.ts`, `f${i}`)) as never;
    let l1Calls = 0;
    const complete = async (system: string, user: string): Promise<Record<string, unknown>> => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "All." }],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        l1Calls += 1;
        if (user.includes("src/f0.ts") && user.includes("src/f7.ts")) {
          const error = new Error("Model output truncated (finish_reason: length)") as Error & {
            code: string;
          };
          error.code = "output-truncated";
          throw error;
        }
        return { entities: [] };
      }
      return {};
    };
    const input = baseInput(complete);
    input.scan = scan;
    const result = await runArchitectureDesignAgent(input);
    // 1 truncated full batch + 2 halves; no same-size retries, no sleep loop.
    expect(l1Calls).toBe(3);
    expect(result.pending.l1Files).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.warnings.join("\n")).toMatch(/截断/);
  });

  it("queues a single-file L1 truncation as pending after one call", async () => {
    const scan = scanFixture();
    scan.files = [fileOf("src/only.ts", "only")] as never;
    let l1Calls = 0;
    const complete = async (system: string): Promise<Record<string, unknown>> => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "All." }],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        l1Calls += 1;
        const error = new Error("Model output truncated (finish_reason: length)") as Error & {
          code: string;
        };
        error.code = "output-truncated";
        throw error;
      }
      return {};
    };
    const input = baseInput(complete);
    input.scan = scan;
    const result = await runArchitectureDesignAgent(input);
    expect(l1Calls).toBe(1);
    expect(result.pending.l1Files).toEqual(["src/only.ts"]);
    expect(result.complete).toBe(false);
    expect(result.failedRounds.some((label) => label.startsWith("L1/"))).toBe(true);
  });

  it("splits a facet batch on output truncation and continues", async () => {
    const scan = scanFixture();
    scan.files = Array.from({ length: 4 }, (_, i) => fileOf(`src/e${i}.ts`, `m${i}`)) as never;
    let facetCalls = 0;
    const complete = async (system: string, user: string): Promise<Record<string, unknown>> => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ name: "src", kind: "module", paths: ["src"], responsibility: "All." }],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        return {
          entities: [0, 1, 2, 3].map((i) => ({
            name: `E${i}`,
            kind: "service",
            responsibility: `Entity ${i}.`,
            module: "src",
            files: [`src/e${i}.ts`],
          })),
        };
      }
      if (/design facets/i.test(system)) {
        facetCalls += 1;
        if (user.includes('"E0"') && user.includes('"E3"')) {
          const error = new Error("Model output truncated (finish_reason: MAX_TOKENS)") as Error & {
            code: string;
          };
          error.code = "output-truncated";
          throw error;
        }
        return { facets: [] };
      }
      return {};
    };
    const input = baseInput(complete);
    input.scan = scan;
    const result = await runArchitectureDesignAgent(input);
    expect(facetCalls).toBe(3);
    expect(result.pending.facetEntities).toEqual([]);
    expect(result.complete).toBe(true);
  });
});

describe("incremental rescan scope (item 5)", () => {
  function countingComplete() {
    const calls: string[] = [];
    const complete = async (system: string, user: string) => {
      if (/L0 module layer/i.test(system)) {
        calls.push("l0");
        return {
          modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds things." }],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        calls.push(
          `l1:${user.includes("billing") ? "billing" : ""}${user.includes("router") ? "router" : ""}`,
        );
        return {
          entities: [
            {
              name: "BillingService",
              kind: "service",
              responsibility: "Charges.",
              files: ["src/billing.ts"],
            },
          ],
        };
      }
      if (/design facets/i.test(system)) {
        calls.push("facet");
        return { facets: [] };
      }
      return {};
    };
    return { calls, complete };
  }

  it("scope narrows L1/facet work; out-of-scope files stay pending, pass not complete", async () => {
    const { calls, complete } = countingComplete();
    const input = baseInput(complete as never);
    const result = await runArchitectureDesignAgent({
      ...input,
      incrementalScopeFiles: ["src/billing.ts"],
    } as never);
    expect(result.scan.nodes.some((n) => n.name === "BillingService")).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.pending.l1Files).toContain("src/router.ts");
    expect(calls.some((call) => call.startsWith("l1:"))).toBe(true);
  });

  it("scope never bypasses the L0 hard gate: no usable L0 means zero L1/facet calls", async () => {
    const calls: string[] = [];
    const complete = async (system: string) => {
      if (/L0 module layer/i.test(system)) {
        calls.push("l0");
        return { modules: [] };
      }
      if (/L1 entity layer/i.test(system)) calls.push("l1");
      if (/design facets/i.test(system)) calls.push("facet");
      return {};
    };
    const input = baseInput(complete as never);
    const result = await runArchitectureDesignAgent({
      ...input,
      incrementalScopeFiles: ["src/billing.ts"],
    } as never);
    expect(result.complete).toBe(false);
    expect(calls).not.toContain("l1");
    expect(calls).not.toContain("facet");
    expect(calls).toContain("l0");
  });
});

describe("H13 incremental rescan is not a no-op", () => {
  function committedGraph() {
    const l0 = scanFixture()
      .nodes.filter((n) => n.level === "L0" && n.path === "src")
      .map((n) => ({ ...n, metadata: { ...n.metadata, semantic: true } }));
    const l1 = (id: string, name: string, file: string, responsibility: string) => ({
      id,
      level: "L1" as const,
      kind: "service" as const,
      parentId: null,
      name,
      path: file,
      file,
      symbol: "",
      responsibility,
      intentId: null,
      status: "active" as const,
      metadata: { origin: "scan", scanned: true, semantic: true, files: [file], module: "src" },
    });
    const facet = {
      id: "facet-charge",
      level: "facet" as const,
      kind: "method" as const,
      parentId: "l1-billing",
      name: "charge",
      path: "src/billing.ts",
      file: "src/billing.ts",
      symbol: "charge",
      responsibility: "Issues a charge (old).",
      intentId: null,
      status: "active" as const,
      metadata: { origin: "scan", scanned: true, semantic: true, parent: "BillingService" },
    };
    return [
      ...l0,
      l1("l1-billing", "BillingService", "src/billing.ts", "Charges cards (old)."),
      l1("l1-router", "RouterService", "src/router.ts", "Routes."),
      facet,
    ] as never[];
  }

  it("changed covered file is re-authored (L1 + facet), not skipped as complete", async () => {
    const calls: string[] = [];
    const complete = async (system: string) => {
      if (/L0 module layer/i.test(system)) {
        calls.push("l0");
        return {
          modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds." }],
        };
      }
      if (/L1 entity layer/i.test(system)) {
        calls.push("l1");
        return {
          entities: [
            {
              name: "BillingService",
              kind: "service",
              responsibility: "Charges cards (new).",
              module: "src",
              files: ["src/billing.ts"],
            },
          ],
        };
      }
      if (/design facets/i.test(system)) {
        calls.push("facet");
        return {
          facets: [
            {
              parent: "BillingService",
              name: "charge",
              symbol: "charge",
              kind: "method",
              file: "src/billing.ts",
              responsibility: "Issues a charge (new).",
            },
          ],
        };
      }
      return {};
    };
    const input = baseInput(complete as never);
    const result = await runArchitectureDesignAgent({
      ...input,
      existingNodes: committedGraph(),
      attempted: {
        l1Files: { "src/billing.ts": "", "src/router.ts": "" },
        facetEntities: { BillingService: "src/billing.ts@", RouterService: "src/router.ts@" },
      },
      incrementalScopeFiles: ["src/billing.ts"],
    } as never);
    expect(calls).toContain("l1");
    expect(calls).toContain("facet");
    expect(result.scan.nodes.find((n) => n.name === "BillingService")?.responsibility).toContain(
      "(new)",
    );
    expect(result.scan.nodes.find((n) => n.level === "facet")?.responsibility).toContain("(new)");
    expect(result.complete).toBe(true);
  });

  it("deleted file prunes its orphan L1 + facet deterministically", async () => {
    const complete = completeStub({
      modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds." }],
      entities: [],
      facets: [],
    });
    const input = baseInput(complete);
    input.scan = {
      ...scanFixture(),
      files: scanFixture().files.filter((file) => file.path !== "src/billing.ts"),
    };
    const result = await runArchitectureDesignAgent({
      ...input,
      existingNodes: committedGraph(),
      attempted: {
        l1Files: { "src/router.ts": "" },
        facetEntities: { RouterService: "src/router.ts@" },
      },
      incrementalScopeFiles: ["src/billing.ts"],
    } as never);
    expect(result.scan.nodes.some((n) => n.name === "BillingService")).toBe(false);
    expect(result.scan.nodes.some((n) => n.level === "facet")).toBe(false);
    expect(result.warnings.join(" ")).toContain("orphaned");
  });

  it("scope batch failure keeps old graph and never reports complete", async () => {
    const complete = async (system: string) => {
      if (/L0 module layer/i.test(system)) {
        return {
          modules: [{ path: "src", name: "src", kind: "module", responsibility: "Holds." }],
        };
      }
      throw Object.assign(new Error("provider down"), { retryAfterSeconds: 0 });
    };
    const input = baseInput(complete as never);
    const result = await runArchitectureDesignAgent({
      ...input,
      existingNodes: committedGraph(),
      attempted: {
        l1Files: { "src/router.ts": "" },
        facetEntities: { RouterService: "src/router.ts@" },
      },
      incrementalScopeFiles: ["src/billing.ts"],
    } as never);
    expect(result.complete).toBe(false);
    expect(result.pending.l1Files).toContain("src/billing.ts");
    // Old entity retained: a failed batch must not delete the graph.
    expect(result.scan.nodes.some((n) => n.name === "BillingService")).toBe(true);
  });
});
