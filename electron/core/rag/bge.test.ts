import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  BGE_DIMS,
  BGE_MIN_MODEL_BYTES,
  BertTokenizer,
  bgeAvailable,
  bgeModelStatus,
  bgePipeline,
} from "./bge";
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
    const dir = join(tmpdir(), `jin-bge-status-${process.pid}`);
    afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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
      // ONNX ModelProto header: ir_version=8 (08 08), graph field 7 (3a ..).
      realSized.set([0x08, 0x08, 0x3a, 0x00], 0);
      expect(bgeModelStatus(asset("real.onnx", realSized))).toBe("available");
      // >1MiB of garbage is NOT available (M3).
      const garbage = Buffer.alloc(BGE_MIN_MODEL_BYTES + 1, 0x41);
      expect(bgeModelStatus(asset("garbage.onnx", garbage))).toBe("invalid-onnx");
      const badIr = Buffer.alloc(BGE_MIN_MODEL_BYTES + 1);
      badIr.set([0x08, 0x63, 0x3a, 0x00], 0);
      expect(bgeModelStatus(asset("badir.onnx", badIr))).toBe("invalid-onnx");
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

  it("WordPiece prefixes only continuation pieces and reserves [SEP]", () => {
    const vocab = new Map<string, number>([
      ["[PAD]", 0],
      ["[UNK]", 100],
      ["[CLS]", 101],
      ["[SEP]", 102],
      ["hello", 200],
      ["world", 201],
      ["un", 202],
      ["##believ", 203],
      ["##able", 204],
    ]);
    const tokenizer = new BertTokenizer({ vocab, maxSeqLen: 8 });
    expect([...tokenizer.encode("hello world").inputIds]).toEqual([101, 200, 201, 102]);
    expect([...tokenizer.encode("unbelievable").inputIds]).toEqual([101, 202, 203, 204, 102]);
    const long = tokenizer.encode(Array.from({ length: 50 }, () => "hello").join(" "));
    expect(long.inputIds.length).toBe(8);
    expect(long.inputIds[7]).toBe(102);
  });

  it("packaging keeps runtime deps out of devDependencies and unpacks onnx closure", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    for (const name of ["onnxruntime-node", "typescript", "typescript-language-server"]) {
      expect(pkg.dependencies[name], name).toBeTruthy();
      expect(pkg.devDependencies[name], name).toBeUndefined();
    }
    expect(pkg.devDependencies["@huggingface/transformers"]).toBeUndefined();
    expect(pkg.scripts["check:signing"]).toContain("check-signing");
    expect(pkg.scripts.build).toContain("check:signing");
    const builder = readFileSync("electron-builder.json5", "utf8");
    for (const name of [
      "onnxruntime-node",
      "onnxruntime-common",
      "adm-zip",
      "global-agent",
      "typescript-language-server",
      "typescript",
    ]) {
      expect(builder, name).toContain(`node_modules/${name}/**/*`);
    }
    expect(builder).not.toContain("@huggingface");
  });

  // L7: conditional fake-green removed — absent weights report as a
  // real skip in the runner count, not a pass.
  it.skipIf(!bgeAvailable())(
    "loads the ONNX runtime and produces a normalized 384-d vector",
    async () => {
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
    },
    60_000,
  );
});
