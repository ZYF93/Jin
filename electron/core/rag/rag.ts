import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ArchSnapshot } from "../../../shared/ledger/types";
import { translate, type Language } from "../../../shared/i18n";
import type { ReuseCandidate, ReusePlan } from "../../../shared/ipc";
import type { ScanResult, ScannedFile } from "../scan/scanner";
import { bgeModelStatus, bgePipeline, type BgeModelStatus } from "./bge";
import { RagStore, type PersistedRagDoc, type RagVectorizerKind } from "./rag-store";
import { cosine, tokenMap, tokenize, vectorize } from "./tokens";

interface RagDoc {
  path: string;
  title: string;
  symbols: string;
  responsibility: string;
  text: string;
  nodeId: string | null;
  tokens: Map<string, number>;
  vector: Float32Array;
  /** Embedding space `vector` belongs to; cosine only within one space. */
  vectorizer: RagVectorizerKind;
  architectureText: string;
  sourceMtimeMs: number;
  sourceSize: number;
}

const MAX_DOC_CHARS = 160_000;

/** Live retrieval vectorizer + degradation reason, for the settings page. */
export interface RagVectorizerStatus {
  vectorizer: "bge" | "feature-hash";
  degraded: boolean;
  /** Null only when BGE is live; otherwise why feature-hash is in use. */
  reason: "missing" | "lfs-pointer" | "too-small" | "invalid-onnx" | "load-failed" | null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function snippetFor(text: string, query: string): string {
  const terms = [...new Set(tokenize(query))].filter((term) => term.length > 1);
  const lower = text.toLowerCase();
  let position = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (position < 0 || found < position)) position = found;
  }
  if (position < 0) {
    return text.split("\n").slice(0, 8).join("\n").slice(0, 500);
  }
  const start = Math.max(0, text.lastIndexOf("\n", Math.max(0, position - 300)) + 1);
  const end = text.indexOf("\n", Math.min(text.length, position + 700));
  return text
    .slice(start, end < 0 ? Math.min(text.length, start + 1000) : end)
    .trim()
    .slice(0, 800);
}

/**
 * Lightweight code reuse retrieval.
 *
 * It combines a BM25-like keyword score, a deterministic feature-hashed dense
 * vector, an FTS5 candidate prefilter and one-hop architecture graph expansion.
 * The in-memory view is a cache; `RagStore` mirrors it into `.jin/cache` so a
 * restart can answer before the next scan completes.
 */
export class RagService {
  private docs: RagDoc[] = [];
  private updatedAt: string | null = null;
  private readonly store: RagStore | null;
  private hydrated = false;
  private pathToNodeId = new Map<string, string>();
  private neighbors = new Map<string, Set<string>>();
  /**
   * BGE pipeline promise. `null` until first use; set on demand. The model
   * file is ~130 MB and loaded lazily so the app start cost is zero when
   * the user never runs a semantic search.
   */
  private bgePromise: Promise<{
    embed: (text: string) => Promise<Float32Array>;
    dims: number;
  }> | null = null;
  /** Model-asset classification at construction (header-only check). */
  private readonly bgeStatus: BgeModelStatus;
  /**
   * Set when the ONNX session fails to load or embed at runtime despite a
   * plausible model file. Retrieval then degrades to feature-hash vectors;
   * the flag makes that visible in `vectorizerStatus()` instead of silent.
   */
  private bgeLoadFailed = false;
  /**
   * Vectorizer used for new docs. When BGE is present, this is the BGE
   * embedder; otherwise the deterministic feature-hash in `tokens.ts`.
   */
  private readonly vectorizer: "bge" | "feature-hash";
  /**
   * In-flight BGE embedding jobs. A single in-memory promise is reused so
   * parallel calls never double-load the ONNX session.
   */
  private bgeEmbedCache = new Map<string, Promise<Float32Array>>();
  /** Serializes update() calls; concurrent index builds must not interleave. */
  private updateChain: Promise<unknown> = Promise.resolve();

  constructor(store: RagStore | null = null) {
    this.store = store;
    this.bgeStatus = bgeModelStatus();
    this.vectorizer = this.bgeStatus === "available" ? "bge" : "feature-hash";
  }

  /**
   * Return the warm BGE pipeline. Triggers the first-time ONNX load.
   * Throws when the model file is missing or the runtime is broken.
   */
  /** Vectorizer new docs/queries use right now (BGE until it fails). */
  private effectiveVectorizer(): "bge" | "feature-hash" {
    return this.vectorizer === "bge" && !this.bgeLoadFailed ? "bge" : "feature-hash";
  }

  private async bge(): Promise<{
    embed: (text: string) => Promise<Float32Array>;
    dims: number;
  }> {
    if (!this.bgePromise) {
      this.bgePromise = bgePipeline().catch((error: unknown) => {
        this.bgePromise = null;
        throw error;
      });
    }
    return this.bgePromise;
  }

  /**
   * Embed a doc into a BGE vector. Returns null when BGE is unavailable
   * so the caller can fall back to feature-hash.
   */
  private async bgeEmbedDoc(doc: {
    path: string;
    title: string;
    symbols: string;
    responsibility: string;
    text: string;
    architectureText: string;
  }): Promise<Float32Array | null> {
    if (this.effectiveVectorizer() !== "bge") return null;
    const text = `${doc.path}\n${doc.title}\n${doc.symbols}\n${doc.responsibility}\n${doc.text}\n${doc.architectureText}`;
    // Key on the full embed text: the old path+length+title key returned
    // a stale vector when content changed at the same length, or when
    // symbols/responsibility/architecture text changed at all.
    const key = createHash("sha256").update(text).digest("hex");
    let job = this.bgeEmbedCache.get(key);
    if (!job) {
      job = this.bge().then((pipeline) => pipeline.embed(text));
      this.bgeEmbedCache.set(key, job);
      // Bounded: a long-lived session must not retain every embedding
      // promise it ever computed.
      while (this.bgeEmbedCache.size > 512) {
        const oldest = this.bgeEmbedCache.keys().next();
        if (oldest.done) break;
        this.bgeEmbedCache.delete(oldest.value);
      }
    }
    try {
      return await job;
    } catch {
      this.bgeEmbedCache.delete(key);
      // The ONNX session failed to load or crashed mid-call. Fall back to
      // the feature-hash vector so retrieval quality degrades gracefully,
      // and record it so the settings page can show the degradation.
      this.bgeLoadFailed = true;
      return null;
    }
  }

  hydrate(): void {
    if (this.hydrated || this.docs.length > 0 || !this.store) {
      this.hydrated = true;
      return;
    }
    try {
      const persisted = this.store.loadAll();
      this.docs = persisted.map((doc) => ({
        path: doc.path,
        title: doc.title,
        symbols: doc.symbols,
        responsibility: doc.responsibility,
        text: doc.text,
        nodeId: doc.nodeId,
        tokens: tokenMap(
          `${doc.path}\n${doc.title}\n${doc.symbols}\n${doc.responsibility}\n${doc.text}\n${doc.architectureText}`,
        ),
        vector: doc.vector,
        vectorizer: doc.vectorizer ?? "unknown",
        architectureText: doc.architectureText,
        sourceMtimeMs: doc.sourceMtimeMs,
        sourceSize: doc.sourceSize,
      }));
      this.pathToNodeId = new Map(
        persisted
          .filter((doc): doc is PersistedRagDoc & { nodeId: string } => Boolean(doc.nodeId))
          .map((doc) => [doc.path, doc.nodeId]),
      );
      this.updatedAt = new Date().toISOString();
    } catch {
      this.docs = [];
    }
    this.hydrated = true;
  }

  update(root: string, scan: ScanResult, snapshot: ArchSnapshot | null): Promise<void> {
    const run = this.updateChain
      .catch(() => undefined)
      .then(() => this.updateOnce(root, scan, snapshot));
    this.updateChain = run;
    return run;
  }

  private async updateOnce(
    root: string,
    scan: ScanResult,
    snapshot: ArchSnapshot | null,
  ): Promise<void> {
    this.hydrate();
    const previous = new Map(this.docs.map((doc) => [doc.path, doc]));
    // Every architecture node that lives in a file, including facet members.
    // Facet responsibilities carry symbol-level intent, so they belong in the
    // retrieval index alongside the L1 node's own responsibility.
    const nodesByFile = new Map<string, ArchSnapshot["nodes"][string][]>();
    if (snapshot) {
      for (const node of Object.values(snapshot.nodes)) {
        if (!node.file) continue;
        const bucket = nodesByFile.get(node.file);
        if (bucket) bucket.push(node);
        else nodesByFile.set(node.file, [node]);
      }
    }

    this.pathToNodeId = new Map();
    this.neighbors = new Map();
    if (snapshot) {
      const link = (left: string, right: string): void => {
        const leftSet = this.neighbors.get(left) ?? new Set<string>();
        leftSet.add(right);
        this.neighbors.set(left, leftSet);
        const rightSet = this.neighbors.get(right) ?? new Set<string>();
        rightSet.add(left);
        this.neighbors.set(right, rightSet);
      };
      for (const edge of Object.values(snapshot.edges)) link(edge.from, edge.to);
      for (const node of Object.values(snapshot.nodes)) {
        if (node.parentId) link(node.id, node.parentId);
      }
      for (const [file, nodes] of nodesByFile) {
        const primary = nodes.find((candidate) => candidate.level !== "facet") ?? nodes[0];
        if (primary) this.pathToNodeId.set(file, primary.id);
      }
    }

    const now = new Date().toISOString();
    const changed: RagDoc[] = [];
    // Index building reads + tokenizes every changed file synchronously.
    // Yield to the event loop every few files so a large first index does
    // not freeze the main process (IPC, window) for its whole duration;
    // the scan structure extraction itself already runs in a worker.
    const docs: RagDoc[] = [];
    let sinceYield = 0;
    for (const file of scan.files) {
      if (++sinceYield >= 16) {
        sinceYield = 0;
        await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }
      const fileNodes = nodesByFile.get(file.path) ?? [];
      const node =
        fileNodes.find((candidate) => candidate.level !== "facet") ?? fileNodes[0] ?? null;
      const cached = previous.get(file.path);
      let sourceMtimeMs = 0;
      let sourceSize = file.bytes;
      try {
        const stat = statSync(join(root, file.path));
        sourceMtimeMs = stat.mtimeMs;
        sourceSize = stat.size;
      } catch {
        // Keep the scanned size and force the file to be read below.
      }
      const symbols = file.exports.join(", ");
      const sourceUnchanged = Boolean(
        cached &&
        cached.sourceMtimeMs > 0 &&
        cached.sourceMtimeMs === sourceMtimeMs &&
        cached.sourceSize === sourceSize &&
        cached.title === file.title &&
        cached.symbols === symbols &&
        cached.responsibility === file.responsibility,
      );
      let text = cached?.text ?? "";
      if (!sourceUnchanged) {
        try {
          text = readFileSync(join(root, file.path), "utf8").slice(0, MAX_DOC_CHARS);
        } catch {
          text = "";
        }
      }
      const architectureParts: string[] = [];
      if (node) {
        architectureParts.push(node.name, node.responsibility);
        const metadata = JSON.stringify(node.metadata);
        if (metadata && metadata !== "{}") architectureParts.push(metadata);
        let parent = node.parentId && snapshot ? snapshot.nodes[node.parentId] : null;
        let depth = 0;
        while (parent && depth < 3) {
          architectureParts.push(parent.name, parent.responsibility);
          parent = parent.parentId && snapshot ? snapshot.nodes[parent.parentId] : null;
          depth += 1;
        }
        for (const facet of fileNodes) {
          if (facet === node || facet.level !== "facet") continue;
          if (architectureParts.length >= 80) break;
          architectureParts.push(facet.name, facet.responsibility);
        }
      }
      const nodeId = node?.id ?? null;
      const architectureText = architectureParts.join("\n");
      const desired = this.effectiveVectorizer();
      const metadataChanged = Boolean(
        cached &&
        (cached.nodeId !== nodeId ||
          cached.architectureText !== architectureText ||
          cached.title !== file.title ||
          cached.symbols !== symbols ||
          cached.responsibility !== file.responsibility),
      );
      let doc: RagDoc;
      if (cached && sourceUnchanged) {
        // Architecture/metadata changes alter the embed text even when the
        // source file is untouched, so tokens (and the vector) must be
        // recomputed then — the old spread kept both stale. A cached
        // vector from the other embedding space (or an untagged legacy
        // row) is likewise re-embedded, never mixed into this index.
        const tokens = metadataChanged
          ? tokenMap(
              `${file.path}\n${file.title}\n${symbols}\n${file.responsibility}\n${text}\n${architectureText}`,
            )
          : cached.tokens;
        const keepVector = !metadataChanged && cached.vectorizer === desired;
        doc = {
          ...cached,
          title: file.title,
          symbols,
          responsibility: file.responsibility,
          nodeId,
          architectureText,
          sourceMtimeMs,
          sourceSize,
          tokens,
          vector: keepVector ? cached.vector : vectorize(tokens),
          vectorizer: keepVector ? cached.vectorizer : "feature-hash",
        };
      } else {
        const tokens = tokenMap(
          `${file.path}\n${file.title}\n${file.exports.join(" ")}\n${file.responsibility}\n${text}\n${architectureText}`,
        );
        doc = {
          path: file.path,
          title: file.title,
          symbols,
          responsibility: file.responsibility,
          text,
          nodeId,
          tokens,
          // Feature-hash placeholder; replaced by the BGE embedding below
          // when BGE is live, and the fallback if that embed fails.
          vector: vectorize(tokens),
          vectorizer: "feature-hash",
          architectureText,
          sourceMtimeMs,
          sourceSize,
        };
      }
      if (
        !cached ||
        !sourceUnchanged ||
        metadataChanged ||
        cached.vectorizer !== desired ||
        doc.vectorizer !== desired
      ) {
        changed.push(doc);
      }
      docs.push(doc);
    }
    this.docs = docs;
    this.updatedAt = now;
    this.hydrated = true;
    // When BGE is live, embed every doc that is not already in BGE space.
    // If ANY embed fails the whole index downgrades to feature-hash:
    // a half-BGE/half-hash index would cosine-compare across spaces.
    if (this.effectiveVectorizer() === "bge") {
      const targets = changed.filter((doc) => doc.vectorizer !== "bge");
      const vectors = await Promise.all(targets.map((doc) => this.bgeEmbedDoc(doc)));
      if (vectors.every((vector) => vector !== null)) {
        targets.forEach((doc, index) => {
          const vector = vectors[index];
          if (vector) {
            doc.vector = vector;
            doc.vectorizer = "bge";
          }
        });
      } else {
        for (const doc of this.docs) {
          if (doc.vectorizer === "feature-hash") continue;
          doc.vector = vectorize(doc.tokens);
          doc.vectorizer = "feature-hash";
          if (!changed.includes(doc)) changed.push(doc);
        }
      }
    }
    if (this.store) {
      try {
        const currentPaths = new Set(this.docs.map((doc) => doc.path));
        const deletedPaths = [...previous.keys()].filter((path) => !currentPaths.has(path));
        this.store.syncChanged(
          changed.map((doc) => ({
            path: doc.path,
            title: doc.title,
            symbols: doc.symbols,
            responsibility: doc.responsibility,
            text: doc.text,
            nodeId: doc.nodeId,
            vector: doc.vector,
            vectorizer: doc.vectorizer,
            updatedAt: now,
            sourceMtimeMs: doc.sourceMtimeMs,
            sourceSize: doc.sourceSize,
            architectureText: doc.architectureText,
          })),
          deletedPaths,
        );
      } catch {
        // The durable cache is disposable; scanning and retrieval still work.
      }
    }
  }

  get size(): number {
    this.hydrate();
    return this.docs.length;
  }

  async search(query: string, limit = 8, language: Language = "en"): Promise<ReuseCandidate[]> {
    this.hydrate();
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    // Pick the query vector to match the docs' vectorizer. When BGE is
    // available we embed the query with BGE; otherwise the feature-hash.
    const queryEmbedding =
      this.effectiveVectorizer() === "bge"
        ? await this.bgeQueryVector(query)
        : { vector: vectorize(tokenMap(query)), vectorizer: "feature-hash" as const };
    const queryVector = queryEmbedding.vector;
    const documentCount = Math.max(1, this.docs.length);
    const averageLength =
      this.docs.reduce((sum, doc) => sum + doc.tokens.size, 0) / documentCount || 1;
    const documentFrequency = new Map<string, number>();
    for (const term of terms) {
      let count = 0;
      for (const doc of this.docs) if (doc.tokens.has(term)) count += 1;
      documentFrequency.set(term, count);
    }
    const ftsPaths = new Set(this.store?.searchPaths(query, 64) ?? []);

    const scored = this.docs.map((doc) => {
      let lexical = 0;
      for (const term of terms) {
        const frequency = doc.tokens.get(term) ?? 0;
        if (frequency === 0) continue;
        const idf = Math.log(
          1 +
            (documentCount - (documentFrequency.get(term) ?? 0) + 0.5) /
              ((documentFrequency.get(term) ?? 0) + 0.5),
        );
        const lengthNorm = 1.2 * (0.25 + (0.75 * doc.tokens.size) / averageLength);
        lexical += idf * ((frequency * 2.2) / (frequency + lengthNorm));
        if (doc.path.toLowerCase().includes(term)) lexical += 1.4;
        if (doc.title.toLowerCase().includes(term)) lexical += 1.1;
        if (doc.symbols.toLowerCase().includes(term)) lexical += 0.9;
        if (doc.architectureText.toLowerCase().includes(term)) lexical += 0.5;
      }
      if (ftsPaths.has(doc.path)) lexical += 0.35;
      // Cosine only inside one embedding space; a doc still in the other
      // space (or an untagged legacy row) scores on keywords alone.
      const vectorScore =
        doc.vectorizer === queryEmbedding.vectorizer
          ? Math.max(0, cosine(queryVector, doc.vector))
          : 0;
      return { doc, score: lexical + vectorScore * 2.8 };
    });

    // One-hop graph expansion: the file that owns a matching concept is often
    // used by, or grouped under, the file the user actually wants to change.
    const preliminary = scored.sort((a, b) => b.score - a.score);
    const seeds = preliminary.filter((entry) => entry.doc.nodeId && entry.score > 0.01).slice(0, 6);
    const seedIds = new Set(seeds.map((entry) => entry.doc.nodeId).filter(Boolean));
    const related = new Set<string>();
    for (const seed of seeds) {
      if (!seed.doc.nodeId) continue;
      for (const neighbor of this.neighbors.get(seed.doc.nodeId) ?? []) {
        if (!seedIds.has(neighbor)) related.add(neighbor);
      }
    }
    const maxSeedScore = preliminary[0]?.score ?? 0;
    const graphBoost = Math.min(1.4, maxSeedScore * 0.14);
    const expanded = related.size
      ? preliminary.map((entry) =>
          entry.doc.nodeId && related.has(entry.doc.nodeId)
            ? { ...entry, score: entry.score + graphBoost }
            : entry,
        )
      : preliminary;

    return expanded
      .filter((entry) => entry.score > 0.01)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(30, limit)))
      .map(({ doc, score }) => ({
        path: doc.path,
        symbol: doc.symbols.slice(0, 180),
        score: Math.round(score * 100) / 100,
        reason:
          doc.responsibility ||
          translate(language, "rag.reasonMatches", { terms: terms.slice(0, 5).join(", ") }),
        snippet: snippetFor(doc.text, query),
      }));
  }

  /**
   * Synchronous search using the feature-hash vector only. Used by `plan`
   * which must not block on a BGE model load. The result is identical to the
   * old search path when BGE is not installed; when BGE is installed the
   * result is still useful but slightly less semantic.
   */
  private searchSync(query: string, limit: number, language: Language = "en"): ReuseCandidate[] {
    this.hydrate();
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    const queryVector = vectorize(tokenMap(query));
    const documentCount = Math.max(1, this.docs.length);
    const averageLength =
      this.docs.reduce((sum, doc) => sum + doc.tokens.size, 0) / documentCount || 1;
    const documentFrequency = new Map<string, number>();
    for (const term of terms) {
      let count = 0;
      for (const doc of this.docs) if (doc.tokens.has(term)) count += 1;
      documentFrequency.set(term, count);
    }
    const ftsPaths = new Set(this.store?.searchPaths(query, 64) ?? []);
    const scored = this.docs.map((doc) => {
      let lexical = 0;
      for (const term of terms) {
        const frequency = doc.tokens.get(term) ?? 0;
        if (frequency === 0) continue;
        const idf = Math.log(
          1 +
            (documentCount - (documentFrequency.get(term) ?? 0) + 0.5) /
              ((documentFrequency.get(term) ?? 0) + 0.5),
        );
        const lengthNorm = 1.2 * (0.25 + (0.75 * doc.tokens.size) / averageLength);
        lexical += idf * ((frequency * 2.2) / (frequency + lengthNorm));
        if (doc.path.toLowerCase().includes(term)) lexical += 1.4;
        if (doc.title.toLowerCase().includes(term)) lexical += 1.1;
        if (doc.symbols.toLowerCase().includes(term)) lexical += 0.9;
        if (doc.architectureText.toLowerCase().includes(term)) lexical += 0.5;
      }
      if (ftsPaths.has(doc.path)) lexical += 0.35;
      // searchSync's query is feature-hash; BGE-space docs get no vector
      // score here rather than a meaningless cross-space cosine.
      const vectorScore =
        doc.vectorizer === "feature-hash" ? Math.max(0, cosine(queryVector, doc.vector)) : 0;
      return { doc, score: lexical + vectorScore * 2.8 };
    });
    const preliminary = scored.sort((a, b) => b.score - a.score);
    return preliminary
      .filter((entry) => entry.score > 0.01)
      .slice(0, Math.max(1, Math.min(30, limit)))
      .map(({ doc, score }) => ({
        path: doc.path,
        symbol: doc.symbols.slice(0, 180),
        score: Math.round(score * 100) / 100,
        reason:
          doc.responsibility ||
          translate(language, "rag.reasonMatches", { terms: terms.slice(0, 5).join(", ") }),
        snippet: snippetFor(doc.text, query),
      }));
  }

  /**
   * Embed a query string with the BGE model. Returns the feature-hash vector
   * when BGE is not available so the caller never sees a missing vector.
   */
  private async bgeQueryVector(
    query: string,
  ): Promise<{ vector: Float32Array; vectorizer: "bge" | "feature-hash" }> {
    if (this.effectiveVectorizer() !== "bge") {
      return { vector: vectorize(tokenMap(query)), vectorizer: "feature-hash" };
    }
    try {
      const pipeline = await this.bge();
      return { vector: await pipeline.embed(query), vectorizer: "bge" };
    } catch {
      this.bgeLoadFailed = true;
      return { vector: vectorize(tokenMap(query)), vectorizer: "feature-hash" };
    }
  }

  /**
   * Embed a query string with the BGE model. Public helper for callers that
   * want a semantic vector without running the full `search` path.
   */
  async embedQuery(query: string): Promise<Float32Array> {
    return (await this.bgeQueryVector(query)).vector;
  }

  plan(query: string, language: Language = "en"): ReusePlan {
    const candidates = this.searchSync(query, 8, language);
    return {
      query,
      summary:
        candidates.length > 0
          ? translate(language, "rag.planFound", {
              count: candidates.length,
              plural: candidates.length === 1 ? "" : "s",
            })
          : translate(language, "rag.planNone"),
      candidates,
      createdAt: new Date().toISOString(),
    };
  }

  filesForPaths(paths: readonly string[]): ScannedFile[] {
    this.hydrate();
    const wanted = new Set(paths);
    return this.docs
      .filter((doc) => wanted.has(doc.path))
      .map((doc) => ({
        path: doc.path,
        absolute: "",
        language: "",
        lines: doc.text.split("\n").length,
        symbolLocations: {},
        bytes: doc.text.length,
        imports: [],
        exports: doc.symbols ? doc.symbols.split(", ").filter(Boolean) : [],
        members: [],
        kind: "function" as const,
        title: doc.title,
        responsibility: doc.responsibility,
      }));
  }

  textForPath(path: string): string | null {
    this.hydrate();
    return this.docs.find((doc) => doc.path === path)?.text ?? null;
  }

  lastUpdated(): string | null {
    return this.updatedAt;
  }

  /**
   * Which vectorizer retrieval is actually using, and why it degraded.
   * `degraded` is true whenever BGE is not the live vectorizer — model
   * missing, an unpulled LFS pointer packaged by mistake, a truncated
   * asset, or an ONNX load/embed failure at runtime — so the settings
   * page can show it instead of retrieval silently losing quality.
   */
  vectorizerStatus(): RagVectorizerStatus {
    if (this.vectorizer === "bge" && !this.bgeLoadFailed) {
      return { vectorizer: "bge", degraded: false, reason: null };
    }
    return {
      vectorizer: "feature-hash",
      degraded: true,
      reason: this.bgeLoadFailed || this.bgeStatus === "available" ? "load-failed" : this.bgeStatus,
    };
  }

  static scoreFloor(score: number): number {
    return clamp(Math.round(score * 100) / 100, 0, 999);
  }
}

export { RagStore } from "./rag-store";
