/**
 * D20: prove (or honestly refute) packaged BGE inference.
 *   vpx ./scripts/verify-bge.ts              # status + inference if weights real
 *   vpx ./scripts/verify-bge.ts --download   # fetch full weights (sha256 = LFS oid) into asset path, then infer
 *   vpx ./scripts/verify-bge.ts --quantized --download  # quantized into .jin-cache, then real inference
 * Exit 2 = weights are an LFS pointer/missing (inference NOT proven).
 * Exit 0 = real ONNX inference ran: dims, unit norm, related>unrelated cosine.
 */
import { join } from "node:path";
import {
  bgeModelStatus,
  bgePipeline,
  bgePipelineForModel,
  resolveBgeAssetPath,
  BGE_DIMS,
} from "../electron/core/rag/bge";
import {
  describeBgeAsset,
  downloadBgeModel,
  defaultBgeCachePath,
} from "../electron/core/rag/bge-download";
const args = process.argv.slice(2);
const asset = resolveBgeAssetPath("bge-small.onnx");
console.log(describeBgeAsset(asset));
if (args.includes("--download")) {
  const quantized = args.includes("--quantized");
  const dest = quantized
    ? defaultBgeCachePath(join(process.cwd(), ".jin-cache"), "quantized")
    : asset;
  console.log(`downloading ${quantized ? "quantized" : "full"} BGE -> ${dest}`);
  const result = await downloadBgeModel({
    variant: quantized ? "quantized" : "full",
    destPath: dest,
  });
  console.log(
    `downloaded ${result.bytes} bytes sha256=${result.sha256} verified=${result.verified}`,
  );
  if (quantized) {
    // M3: exit 0 means real inference ran — including for quantized.
    // Download alone proves nothing about the weights.
    console.log(
      "quantized model cached; bundled asset unchanged (packaging switch needs recall re-measure). " +
        "Running real inference against the quantized file before claiming success…",
    );
    const pipeline = await bgePipelineForModel(dest);
    const vector = await pipeline.embed("architecture scan module graph");
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    console.log(`quantized inference: dims=${vector.length} norm=${norm.toFixed(4)}`);
    if (vector.length !== BGE_DIMS || Math.abs(norm - 1) > 0.01) {
      console.error("quantized BGE inference sanity FAILED (downloaded but NOT verified)");
      process.exit(1);
    }
    console.log("quantized BGE inference OK (bundled asset still unchanged)");
    process.exit(0);
  }
}
if (bgeModelStatus(asset) !== "available") {
  console.error("BGE inference NOT proven: weights unavailable (see above).");
  process.exit(2);
}
const started = Date.now();
const pipeline = await bgePipeline();
const [a, b, c] = await Promise.all([
  pipeline.embed("architecture scan module graph"),
  pipeline.embed("module dependency graph architecture"),
  pipeline.embed("banana bread recipe oven"),
]);
const cosine = (x: Float32Array, y: Float32Array) =>
  x.reduce((sum, v, i) => sum + v * (y[i] ?? 0), 0);
const norm = Math.sqrt(a.reduce((sum, v) => sum + v * v, 0));
console.log(
  `dims=${a.length} expected=${BGE_DIMS} norm=${norm.toFixed(4)} related=${cosine(a, b).toFixed(4)} unrelated=${cosine(a, c).toFixed(4)} elapsedMs=${Date.now() - started}`,
);
if (a.length !== BGE_DIMS || Math.abs(norm - 1) > 0.01 || cosine(a, b) <= cosine(a, c)) {
  console.error("BGE inference sanity FAILED");
  process.exit(1);
}
console.log("BGE inference OK");
