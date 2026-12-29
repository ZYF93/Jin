import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BGE_FULL_BYTES,
  BGE_FULL_SHA256,
  BGE_MIN_MODEL_BYTES,
  bgeModelStatus,
  validateOnnxHeader,
} from "./bge";
/**
 * On-demand BGE model acquisition (D20).
 * Reality today: the bundled asset in this checkout is an unpulled Git LFS
 * pointer (134 bytes), so packaged inference cannot be proven until the
 * real weights exist. Two supported ways to get them, both checksum-gated:
 *  1. `git lfs pull` (canonical; sha256 below is the LFS oid).
 *  2. This downloader: fetch the same weights from the upstream HF repo,
 *     verify sha256 == LFS oid, atomically install over the pointer.
 * A quantized variant (~33 MB vs ~130 MB) is offered for size-sensitive
 * packaging; it has no LFS oid, so its sha256 is reported, not pinned,
 * and switching the bundled asset to it is a deliberate packaging change
 * (recall must be re-measured with scripts/rag-recall.ts first).
 */
export { BGE_FULL_BYTES, BGE_FULL_SHA256 };
export type BgeVariant = "full" | "quantized";
export interface BgeDownloadPlan {
  variant: BgeVariant;
  url: string;
  expectedSha256: string | null;
  approxBytes: number;
}
export function bgeDownloadPlan(variant: BgeVariant): BgeDownloadPlan {
  const base = "https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/main/onnx";
  return variant === "full"
    ? {
        variant,
        url: `${base}/model.onnx`,
        expectedSha256: BGE_FULL_SHA256,
        approxBytes: BGE_FULL_BYTES,
      }
    : {
        variant,
        url: `${base}/model_quantized.onnx`,
        expectedSha256: null,
        approxBytes: 33_000_000,
      };
}
export interface BgeInstallResult {
  path: string;
  bytes: number;
  sha256: string;
  verified: boolean;
}
export async function downloadBgeModel(input: {
  variant?: BgeVariant;
  destPath: string;
  fetchBytes?: (url: string) => Promise<Uint8Array>;
}): Promise<BgeInstallResult> {
  const plan = bgeDownloadPlan(input.variant ?? "full");
  const fetchBytes =
    input.fetchBytes ??
    (async (url: string) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`BGE download failed: HTTP ${response.status} ${url}`);
      return new Uint8Array(await response.arrayBuffer());
    });
  const bytes = await fetchBytes(plan.url);
  if (bytes.byteLength < BGE_MIN_MODEL_BYTES) {
    throw new Error(
      `BGE download too small (${bytes.byteLength} bytes); refusing to install a placeholder.`,
    );
  }
  const header = validateOnnxHeader(bytes.subarray(0, 4096));
  if (!header.ok) {
    throw new Error(
      `BGE download is not a valid ONNX model (${header.reason}); refusing to install.`,
    );
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (plan.expectedSha256 && sha256 !== plan.expectedSha256) {
    throw new Error(
      `BGE sha256 mismatch: got ${sha256}, expected LFS oid ${plan.expectedSha256}; not installed.`,
    );
  }
  mkdirSync(dirname(input.destPath), { recursive: true });
  const tmp = `${input.destPath}.download-${process.pid}`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, input.destPath);
  return {
    path: input.destPath,
    bytes: bytes.byteLength,
    sha256,
    verified: plan.expectedSha256 !== null,
  };
}
/** Human/CI-readable status line; a pointer is stated, never hidden. */
export function describeBgeAsset(path: string): string {
  const status = bgeModelStatus(path);
  if (status === "lfs-pointer")
    return `BGE asset at ${path} is an UNPULLED GIT LFS POINTER, not weights. Run git lfs pull or scripts/verify-bge.ts --download. Packaged inference is NOT proven in this state.`;
  if (status === "missing") return `BGE asset missing at ${path}.`;
  if (status === "invalid-onnx")
    return `BGE asset at ${path} is not a valid ONNX model (header check failed); it is corrupt or a placeholder. Packaged inference is NOT proven in this state.`;
  if (status === "too-small")
    return `BGE asset at ${path} is truncated (${existsSync(path) ? statSync(path).size : 0} bytes).`;
  return `BGE asset available at ${path} (${statSync(path).size} bytes).`;
}
export function defaultBgeCachePath(cacheDir: string, variant: BgeVariant): string {
  return join(cacheDir, variant === "full" ? "bge-small.onnx" : "bge-small-quantized.onnx");
}
