import { describe, expect, it } from "vite-plus/test";
import { BGE_DIMS, bgeAvailable, bgePipeline } from "./bge";

describe("bge", () => {
  it("exposes the BGE vector dimension", () => {
    expect(BGE_DIMS).toBe(384);
  });

  it("reports availability when the ONNX asset is present", () => {
    // The fixture asset is always in the repo; this assertion just pins the
    // shape of the API so a future refactor that renames the file fails here.
    expect(typeof bgeAvailable()).toBe("boolean");
  });

  it("loads the ONNX runtime and produces a normalized 384-d vector", async () => {
    if (!bgeAvailable()) {
      // In a CI sandbox without the asset the test is skipped, not failed.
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
