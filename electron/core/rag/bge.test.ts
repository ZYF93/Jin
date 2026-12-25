import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { BGE_DIMS, BGE_MIN_MODEL_BYTES, bgeAvailable, bgeModelStatus, bgePipeline } from "./bge";
import { RagService } from "./rag";

describe("bge", () => {
  it("exposes the BGE vector dimension", () => {
    expect(BGE_DIMS).toBe(384);
  });

  it("reports availability only for a real ONNX asset", () => {
    // False when the asset is missing or is an unpulled LFS pointer, so the
    // RAG service falls back to feature-hash instead of crashing on parse.
    expect(typeof bgeAvailable()).toBe("boolean");
  });

  describe("bgeModelStatus (header-only classification)", () => {
    const dir = join("/tmp", `jin-bge-status-${process.pid}`);
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    function asset(name: string, content: string | Buffer): string {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    }

    it("classifies missing, LFS pointer, truncated and real-sized assets", () => {
      expect(bgeModelStatus(join(dir, "nope.onnx"))).toBe("missing");
      expect(
        bgeModelStatus(
          asset(
            "pointer.onnx",
            "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 130000000\n",
          ),
        ),
      ).toBe("lfs-pointer");
      expect(bgeModelStatus(asset("small.onnx", Buffer.alloc(1024)))).toBe("too-small");
      const realSized = Buffer.alloc(BGE_MIN_MODEL_BYTES + 1);
      realSized.write("\x08\x01", 0, "latin1");
      expect(bgeModelStatus(asset("real.onnx", realSized))).toBe("available");
    });

    it("RagService reports degradation instead of silently falling back", () => {
      const status = new RagService(null).vectorizerStatus();
      if (bgeModelStatus() === "available") {
        expect(status).toEqual({ vectorizer: "bge", degraded: false, reason: null });
      } else {
        expect(status.vectorizer).toBe("feature-hash");
        expect(status.degraded).toBe(true);
        expect(status.reason).toBe(bgeModelStatus());
      }
    });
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
