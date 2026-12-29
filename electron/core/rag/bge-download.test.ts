import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  BGE_FULL_SHA256,
  bgeDownloadPlan,
  describeBgeAsset,
  downloadBgeModel,
} from "./bge-download";
describe("D20 BGE download plan", () => {
  it("full variant pins the LFS oid; quantized reports unpinned", () => {
    expect(bgeDownloadPlan("full").expectedSha256).toBe(BGE_FULL_SHA256);
    expect(bgeDownloadPlan("quantized").expectedSha256).toBeNull();
    expect(bgeDownloadPlan("quantized").approxBytes).toBeLessThan(
      bgeDownloadPlan("full").approxBytes,
    );
  });
  it("refuses a checksum mismatch and a placeholder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-bge-"));
    try {
      const dest = join(dir, "model.onnx");
      // Garbage >1MiB is refused by the ONNX header check (M3) before sha.
      await expect(
        downloadBgeModel({ destPath: dest, fetchBytes: async () => new Uint8Array(2_000_000) }),
      ).rejects.toThrow(/not a valid ONNX/);
      const validHeader = new Uint8Array(2_000_000);
      validHeader.set([0x08, 0x08, 0x3a, 0x00], 0);
      await expect(
        downloadBgeModel({ destPath: dest, fetchBytes: async () => validHeader }),
      ).rejects.toThrow(/sha256 mismatch/);
      await expect(
        downloadBgeModel({
          destPath: dest,
          variant: "quantized",
          fetchBytes: async () => new Uint8Array(10),
        }),
      ).rejects.toThrow(/too small/);
      const payload = new Uint8Array(2_000_000).fill(7);
      payload.set([0x08, 0x08, 0x3a, 0x00], 0);
      const result = await downloadBgeModel({
        destPath: dest,
        variant: "quantized",
        fetchBytes: async () => payload,
      });
      expect(result.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
      expect(readFileSync(dest).byteLength).toBe(2_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("states a pointer plainly", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-bge-"));
    try {
      const path = join(dir, "bge-small.onnx");
      writeFileSync(
        path,
        "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 133093490\n",
      );
      expect(describeBgeAsset(path)).toContain("UNPULLED GIT LFS POINTER");
      expect(describeBgeAsset(path)).toContain("NOT proven");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
