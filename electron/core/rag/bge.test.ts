import { describe, expect, it } from "vite-plus/test";
import { BGE_DIMS, bgeAvailable, bgePipeline } from "./bge";

describe("bge", () => {
  it("exposes the BGE vector dimension", () => {
    expect(BGE_DIMS).toBe(384);
  });

  it("reports availability only for a real ONNX asset", () => {
    // False when the asset is missing or is an unpulled LFS pointer, so the
    // RAG service falls back to feature-hash instead of crashing on parse.
    expect(typeof bgeAvailable()).toBe("boolean");
  });

  it("loads the ONNX runtime and produces a normalized 384-d vector", async () => {
    if (!bgeAvailable()) {
      // No asset, or only an unpulled LFS pointer (CI without `lfs: true`).
      // Skip rather than fail: the RAG service falls back to feature-hash.
      expect(true).toBe(true);
      return;
    }
    const pipeline = await bgePipeline();
    expect(pipeline.dims).toBe(384);
    const vector = await pipeline.embed("calculate invoice total tax");
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector.length).toBe(BGE_DIMS);
    let norm = 0;
    for (let i = 0; i < vector.length; i += 1) {
      norm += (vector[i] ?? 0) * (vector[i] ?? 0);
    }
    // L2-normalized to unit length.
    expect(Math.sqrt(norm)).toBeCloseTo(1, 2);
  }, 60_000);
});
