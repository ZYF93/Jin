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
 * The vocabulary is checked too: a missing/truncated vocab packages just
 * as happily and only fails when the tokenizer first loads.
 *
 * Usage: node scripts/check-bge-asset.mjs [path-to-bge-small.onnx] [path-to-vocab.txt]
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";
const BGE_MIN_MODEL_BYTES = 1024 * 1024;
const BGE_FULL_SHA256 =
  process.env.JIN_BGE_SHA256 ?? "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35";
const BGE_FULL_BYTES = 133_093_490;

/** Mirror of validateOnnxHeader in electron/core/rag/bge.ts. */
function validateOnnxHeader(head) {
  let offset = 0;
  const readVarint = () => {
    let value = 0;
    let shift = 0;
    while (offset < head.length && shift < 35) {
      const byte = head[offset++];
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
    return null;
  };
  let irVersion;
  let sawGraphOrOpset = false;
  for (let fields = 0; fields < 16 && offset < head.length; fields++) {
    const tag = readVarint();
    if (tag === null || tag === 0) break;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field === 1 && wire === 0) {
      irVersion = readVarint();
      if (irVersion === null) return "truncated ir_version";
    } else if (wire === 0) {
      if (readVarint() === null) break;
    } else if (wire === 2) {
      const length = readVarint();
      if (length === null) break;
      if (field === 7 || field === 8) {
        sawGraphOrOpset = true;
        break;
      }
      offset += length;
    } else {
      return `unexpected protobuf wire type ${wire} at field ${field}`;
    }
  }
  if (irVersion === undefined) return "no ir_version field (not ONNX ModelProto)";
  if (irVersion < 1 || irVersion > 12) return `implausible ir_version ${irVersion}`;
  if (!sawGraphOrOpset) return "no graph/opset field in ONNX header window";
  return null;
}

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
  const head = Buffer.alloc(4096);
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
  const headerProblem = validateOnnxHeader(head.subarray(0, read));
  if (headerProblem) {
    console.error(
      `BGE model asset at ${path} is not a valid ONNX model (${headerProblem}); ` +
        "refusing to package garbage weights. Run `git lfs pull` before packaging.",
    );
    process.exit(1);
  }
  if (!process.env.JIN_BGE_SHA256 && size !== BGE_FULL_BYTES) {
    console.error(
      `BGE model asset at ${path} is ${size} bytes, expected ${BGE_FULL_BYTES} (pinned full model); ` +
        "truncated, quantized, or wrong file. Set JIN_BGE_SHA256 only for a deliberate model switch.",
    );
    process.exit(1);
  }
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (sha256 !== BGE_FULL_SHA256) {
    console.error(
      `BGE model asset sha256 mismatch at ${path}: got ${sha256}, expected ${BGE_FULL_SHA256}; refusing to package.`,
    );
    process.exit(1);
  }
  console.log(
    `BGE model asset OK: ${path} (${(size / 1024 / 1024).toFixed(1)} MiB, sha256 verified)`,
  );
} finally {
  closeSync(fd);
}

const vocabPath = process.argv[3]
  ? resolve(process.argv[3])
  : join(dirname(path), "bge-small-vocab.txt");
let vocab;
try {
  vocab = readFileSync(vocabPath, "utf8");
} catch {
  console.error(`BGE vocabulary missing at ${vocabPath}; packaging would ship a broken tokenizer.`);
  process.exit(1);
}
if (vocab.startsWith(LFS_POINTER_PREFIX)) {
  console.error(
    `BGE vocabulary at ${vocabPath} is an unpulled Git LFS pointer. Run \`git lfs pull\`.`,
  );
  process.exit(1);
}
const lines = vocab.split("\n").map((line) => line.replace(/\r$/, ""));
// BERT special tokens sit at fixed ids in the BGE vocab; a truncated or
// wrong vocab shifts every embedding the model produces.
const expected = new Map([
  [0, "[PAD]"],
  [100, "[UNK]"],
  [101, "[CLS]"],
  [102, "[SEP]"],
]);
for (const [index, token] of expected) {
  if (lines[index] !== token) {
    console.error(
      `BGE vocabulary at ${vocabPath} has ${JSON.stringify(lines[index])} at id ${index}, expected ${token}; ` +
        "it is truncated or not the BGE-small vocab.",
    );
    process.exit(1);
  }
}
if (lines.filter(Boolean).length < 10_000) {
  console.error(`BGE vocabulary at ${vocabPath} has only ${lines.filter(Boolean).length} tokens.`);
  process.exit(1);
}
console.log(`BGE vocabulary OK: ${vocabPath} (${lines.filter(Boolean).length} tokens)`);
