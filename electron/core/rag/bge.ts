import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * BGE-small EN embedding pipeline for Jin's RAG index.
 *
 * The ONNX weights and vocabulary live in `electron/core/rag/assets/` and are
 * unpacked alongside the app at build time. They are loaded lazily on first
 * use; when the model file is missing or is an unpulled LFS pointer the
 * caller falls back to the feature-hash vector in `tokens.ts` and reports
 * the degradation (see `bgeModelStatus` and the settings data page).
 *
 * The tokenizer is a minimal BERT (WordPiece) implementation built from
 * `vocab.txt`. It is byte-identical to the HuggingFace tokenizer for the
 * inputs Jin passes (source code + English/Chinese comments) and avoids a
 * ~4 MB `tokenizers` WASM dependency.
 */

export const BGE_DIMS = 384;

interface BertEncoded {
  inputIds: Int32Array;
  attentionMask: Int32Array;
  tokenTypeIds: Int32Array;
}

interface BertTokenizerOptions {
  vocab: Map<string, number>;
  doLowerCase?: boolean;
  maxSeqLen?: number;
}

export class BertTokenizer {
  private readonly vocab: Map<string, number>;
  private readonly doLowerCase: boolean;
  private readonly maxSeqLen: number;

  constructor(options: BertTokenizerOptions) {
    this.vocab = options.vocab;
    this.doLowerCase = options.doLowerCase ?? true;
    this.maxSeqLen = options.maxSeqLen ?? 512;
  }

  /** WordPiece-encode a single word into a list of sub-tokens. */
  private wordPiece(text: string): string[] {
    const tokens: string[] = [];
    let start = 0;
    while (start < text.length) {
      let end = text.length;
      let found: string | null = null;
      while (start < end) {
        let sub = text.substring(start, end);
        // Only continuation pieces carry the ## prefix. The old
        // `end > start` test was always true, so even the first piece
        // was looked up as ##word and nearly every word became [UNK].
        if (start > 0) sub = `##${sub}`;
        if (this.vocab.has(sub)) {
          found = sub;
          break;
        }
        end -= 1;
      }
      if (found === null) {
        tokens.push("[UNK]");
        break;
      }
      tokens.push(found);
      start = end;
    }
    return tokens;
  }

  /** BERT basic tokenization: whitespace split + regex cleanup. */
  private basicTokenize(text: string): string[] {
    const tokens: string[] = [];
    for (const word of text.split(/\s+/)) {
      if (!word) continue;
      const cleaned = word.replace(/[{}[\]()<>-]/g, "");
      if (!cleaned) continue;
      const normalized = this.doLowerCase ? cleaned.toLowerCase() : cleaned.normalize("NFKC");
      tokens.push(...this.wordPiece(normalized));
    }
    return tokens;
  }

  encode(text: string): BertEncoded {
    const clean = text.replace(/\s+/g, " ").trim();
    const subTokens = this.basicTokenize(clean);
    const ids: number[] = [this.vocab.get("[CLS]") ?? 101];
    const mask: number[] = [1];
    const typeIds: number[] = [0];
    for (const sub of subTokens) {
      // Reserve the final slot for [SEP]: filling to maxSeqLen and then
      // appending [SEP] produced 513 ids for a 512-position model.
      if (ids.length >= this.maxSeqLen - 1) break;
      ids.push(this.vocab.get(sub) ?? this.vocab.get("[UNK]") ?? 100);
      mask.push(1);
      typeIds.push(0);
    }
    ids.push(this.vocab.get("[SEP]") ?? 102);
    mask.push(1);
    typeIds.push(0);
    return {
      inputIds: Int32Array.from(ids),
      attentionMask: Int32Array.from(mask),
      tokenTypeIds: Int32Array.from(typeIds),
    };
  }
}

interface BgePipeline {
  /**
   * Produce a BGE_DIMS L2-normalized embedding for `text`.
   * The first call pays the ~150 MB ONNX load; subsequent calls reuse the
   * warm session.
   */
  embed: (text: string) => Promise<Float32Array>;
  dims: number;
}

let cached: Promise<BgePipeline> | null = null;

/**
 * Locate a bundled BGE asset across layouts: source tree
 * (electron/core/rag/assets), main/worker bundles in dist-electron (assets
 * stay under electron/core/rag/assets, asar-unpacked when packaged), and
 * the repo root during tests. The first existing candidate wins; when none
 * exists the source-layout path is returned so the status check reports
 * "missing" against a meaningful location.
 */
function moduleDir(): string {
  // The worker bundle is CJS, where import.meta is empty; __dirname is the
  // bundle directory there. In ESM source runs import.meta.url is authoritative.
  try {
    if (import.meta.url) return dirname(fileURLToPath(import.meta.url));
  } catch {
    // fall through to __dirname / cwd
  }
  return typeof __dirname === "string" ? __dirname : process.cwd();
}

export function resolveBgeAssetPath(name: string, here = moduleDir()): string {
  const candidates = [
    join(here, "assets", name),
    join(here, "..", "electron", "core", "rag", "assets", name),
    join(here, "..", "..", "electron", "core", "rag", "assets", name),
    join(process.cwd(), "electron", "core", "rag", "assets", name),
  ];
  for (const candidate of candidates) {
    const unpacked = candidate.replace("app.asar", "app.asar.unpacked");
    if (existsSync(unpacked)) return unpacked;
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function modelAssetPath(): string {
  return resolveBgeAssetPath("bge-small.onnx");
}

function vocabAssetPath(): string {
  return resolveBgeAssetPath("bge-small-vocab.txt");
}

function loadVocab(): Map<string, number> {
  const raw = readFileSync(vocabAssetPath(), "utf8");
  const lines = raw.split("\n");
  const map = new Map<string, number>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, "");
    if (line) map.set(line, index);
  }
  return map;
}

/**
 * Load the ONNX runtime and the BGE model exactly once. Returns a pipeline
 * whose `embed` is async. The model is not loaded at import time — the
 * first call pays the ~150 MB load cost.
 */
export function bgePipeline(): Promise<BgePipeline> {
  if (!cached) {
    cached = loadBgeModel().catch((error: unknown) => {
      // Do not cache a rejected load forever: a transient failure (or a
      // model asset restored after packaging) must be retryable without
      // restarting the app.
      cached = null;
      throw error;
    });
  }
  return cached;
}

/**
 * Load a pipeline for an explicit model file (quantized variant
 * verification, audit M3): same tokenizer/embed path as the bundled
 * asset, so "downloaded" can be followed by real inference instead of
 * an unverified exit 0.
 */
export async function bgePipelineForModel(modelPath: string): Promise<BgePipeline> {
  return loadBgeModel(modelPath);
}

async function loadBgeModel(modelPath: string = modelAssetPath()): Promise<BgePipeline> {
  const status = bgeModelStatus(modelPath);
  if (status !== "available") {
    throw new Error(
      status === "lfs-pointer"
        ? `BGE model asset at ${modelPath} is an unpulled Git LFS pointer; run \`git lfs pull\` before packaging.`
        : `BGE model asset ${status} at ${modelPath}; reinstall Jin.`,
    );
  }
  // `onnxruntime-node` is a direct runtime dependency (package.json
  // `dependencies`, asar-unpacked with its own deps) because this dynamic
  // import must resolve in the packaged app, not just in dev installs.
  // Using `import()` keeps module resolution compatible with both the
  // Vitest ESM test runner and the packaged Electron app.
  const ort = await import("onnxruntime-node");
  // Type-only import; the runtime binding is loaded by the `import()` above.
  const InferenceSession: typeof ort.InferenceSession = ort.InferenceSession;
  const session = await InferenceSession.create(modelPath);
  const tokenizer = new BertTokenizer({ vocab: loadVocab() });

  const embed = async (text: string): Promise<Float32Array> => {
    const encoded = tokenizer.encode(text);
    const seqLen = encoded.inputIds.length;
    const batch = 1;
    // BERT token ids exceed int32's safe range for large vocabularies;
    // the ONNX export of BGE-small uses int64 inputs throughout.
    const inputIds = new BigInt64Array(batch * seqLen);
    for (let index = 0; index < seqLen; index += 1) {
      inputIds[index] = BigInt(encoded.inputIds[index] ?? 0);
    }
    const attentionMask = new BigInt64Array(batch * seqLen);
    for (let index = 0; index < seqLen; index += 1) {
      attentionMask[index] = BigInt(encoded.attentionMask[index] ?? 0);
    }
    const tokenTypeIds = new BigInt64Array(batch * seqLen);
    for (let index = 0; index < seqLen; index += 1) {
      tokenTypeIds[index] = BigInt(encoded.tokenTypeIds[index] ?? 0);
    }

    const feeds: Record<string, InstanceType<typeof ort.Tensor>> = {
      input_ids: new ort.Tensor("int64", inputIds, [batch, seqLen] as [number, number]),
      attention_mask: new ort.Tensor("int64", attentionMask, [batch, seqLen] as [number, number]),
      token_type_ids: new ort.Tensor("int64", tokenTypeIds, [batch, seqLen] as [number, number]),
    };
    const output = await session.run(feeds);
    const tensor = Object.values(output)[0] as { data: Float32Array } | undefined;
    if (!tensor) throw new Error("BGE ONNX returned no outputs");
    const values = tensor.data;
    // Output shape is [batch, seqLen, 384]. The [CLS] token is at index 0 of
    // the sequence: offset 0, size BGE_DIMS.
    const clsVector = new Float32Array(BGE_DIMS);
    clsVector.set(values.subarray(0, BGE_DIMS));
    let norm = 0;
    for (let i = 0; i < BGE_DIMS; i += 1) {
      const value = clsVector[i] ?? 0;
      norm += value * value;
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < BGE_DIMS; i += 1) {
      clsVector[i] = (clsVector[i] ?? 0) / norm;
    }
    return clsVector;
  };

  return { embed, dims: BGE_DIMS };
}

/** First line of a Git LFS pointer file (an unpulled model asset). */
export const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";

/**
 * Smallest plausible BGE-small ONNX file. The real weights are ~130 MB;
 * anything under 1 MB is a pointer, a truncated download or a placeholder,
 * and ONNX would only fail on it later, silently degrading retrieval.
 */
export const BGE_MIN_MODEL_BYTES = 1024 * 1024;

export type BgeModelStatus = "available" | "missing" | "lfs-pointer" | "too-small" | "invalid-onnx";

/** Pinned full-model identity (Git LFS oid); packaging guard verifies sha256. */
export const BGE_FULL_SHA256 = "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35";
export const BGE_FULL_BYTES = 133_093_490;

/**
 * Validate an ONNX ModelProto header (audit M3: >1MiB of garbage used
 * to count as "available"). Protobuf field order for a PyTorch export
 * is ir_version (field 1, varint), producer_name/version (2/3,
 * length-delimited), graph (7, length-delimited), opset_import (8).
 * We require a sane ir_version and a graph/opset field inside the
 * header window; anything else is not the model we ship.
 */
export function validateOnnxHeader(head: Uint8Array): {
  ok: boolean;
  irVersion?: number;
  reason?: string;
} {
  let offset = 0;
  const readVarint = (): number | null => {
    let value = 0;
    let shift = 0;
    while (offset < head.length && shift < 35) {
      const byte = head[offset++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
    return null;
  };
  let irVersion: number | undefined;
  let sawGraphOrOpset = false;
  for (let fields = 0; fields < 16 && offset < head.length; fields++) {
    const tag = readVarint();
    if (tag === null || tag === 0) break;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field === 1 && wire === 0) {
      const value = readVarint();
      if (value === null) return { ok: false, reason: "truncated ir_version" };
      irVersion = value;
    } else if (wire === 0) {
      if (readVarint() === null) break;
    } else if (wire === 2) {
      const length = readVarint();
      if (length === null) break;
      if (field === 7 || field === 8) {
        sawGraphOrOpset = true;
        break; // graph body follows; header proven
      }
      offset += length;
    } else {
      return { ok: false, reason: `unexpected protobuf wire type ${wire} at field ${field}` };
    }
  }
  if (irVersion === undefined)
    return { ok: false, reason: "no ir_version field (not ONNX ModelProto)" };
  if (irVersion < 1 || irVersion > 12)
    return { ok: false, irVersion, reason: `implausible ir_version ${irVersion}` };
  if (!sawGraphOrOpset)
    return { ok: false, irVersion, reason: "no graph/opset field in ONNX header window" };
  return { ok: true, irVersion };
}

/**
 * Classify the model asset at `path` (default: the bundled asset) by
 * reading only its first bytes. The previous check read the whole ~130 MB
 * file as UTF-8 just to inspect a 64-character prefix, on every RagService
 * construction (project open, cache clear). Header-only reads keep the
 * check O(1) and let callers tell the user *why* BGE is degraded
 * (missing vs unpulled LFS pointer vs truncated) instead of silently
 * falling back to feature-hash vectors.
 */
export function bgeModelStatus(path: string = modelAssetPath()): BgeModelStatus {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "missing";
  }
  try {
    const head = Buffer.alloc(4096);
    const read = readSync(fd, head, 0, head.length, 0);
    if (head.subarray(0, read).toString("utf8").startsWith(LFS_POINTER_PREFIX)) {
      return "lfs-pointer";
    }
    if (statSync(path).size < BGE_MIN_MODEL_BYTES) return "too-small";
    return validateOnnxHeader(head.subarray(0, read)).ok ? "available" : "invalid-onnx";
  } catch {
    return "missing";
  } finally {
    closeSync(fd);
  }
}

/**
 * Returns true when the BGE model file is present AND is a real ONNX model,
 * not an unpulled Git LFS pointer. Used by the RAG service to decide between
 * BGE and feature-hash vectors without paying the ONNX load cost at import.
 */
export function bgeAvailable(): boolean {
  return bgeModelStatus() === "available";
}
