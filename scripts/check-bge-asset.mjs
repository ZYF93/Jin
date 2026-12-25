#!/usr/bin/env node
/**
 * Fail packaging when the BGE model asset is not a real ONNX file.
 *
 * The weights live in Git LFS; a clone that never ran `git lfs pull`
 * holds a ~130-byte pointer file instead, and electron-builder would
 * happily package that pointer. The app then silently degrades to
 * feature-hash retrieval. This guard reads only the file header (the
 * model is ~130 MB) and mirrors `bgeModelStatus` in
 * electron/core/rag/bge.ts — keep the prefix and size floor in sync.
 *
 * Usage: node scripts/check-bge-asset.mjs [path-to-bge-small.onnx]
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";
const BGE_MIN_MODEL_BYTES = 1024 * 1024;

const path = process.argv[2]
  ? resolve(process.argv[2])
  : join(dirname(fileURLToPath(import.meta.url)), "..", "electron/core/rag/assets/bge-small.onnx");

let fd;
try {
  fd = openSync(path, "r");
} catch {
  console.error(`BGE model asset missing at ${path}. Run \`git lfs pull\` before packaging.`);
  process.exit(1);
}
try {
  const head = Buffer.alloc(64);
  const read = readSync(fd, head, 0, head.length, 0);
  if (head.subarray(0, read).toString("utf8").startsWith(LFS_POINTER_PREFIX)) {
    console.error(
      `BGE model asset at ${path} is an unpulled Git LFS pointer, not the ONNX weights. ` +
        "Run `git lfs pull` before packaging; shipping the pointer silently degrades retrieval to feature-hash vectors.",
    );
    process.exit(1);
  }
  const size = statSync(path).size;
  if (size < BGE_MIN_MODEL_BYTES) {
    console.error(
      `BGE model asset at ${path} is only ${size} bytes (expected ~130 MB); it is truncated or a placeholder. ` +
        "Run `git lfs pull` before packaging.",
    );
    process.exit(1);
  }
  console.log(`BGE model asset OK: ${path} (${(size / 1024 / 1024).toFixed(1)} MiB)`);
} finally {
  closeSync(fd);
}
