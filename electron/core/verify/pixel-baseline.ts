import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type * as Electron from "electron";
import type { ImplementationCheck } from "../../../shared/ledger/types";
import {
  evaluatePixelDiff,
  pixelDiffRatio,
  type PixelDiffMode,
  type RgbaImage,
  type ScreenshotPlanItem,
} from "./visual-verify";

/**
 * Pixel-diff baseline management: where baselines live, how they are
 * recorded, and how a fresh capture is compared against them.
 *
 * Layout (one directory per project, meant to be committed):
 *   <dir>/<itemId>.png        baseline capture, e.g. root@desktop.png
 *   <dir>/manifest.json       { version: 1, entries: { <itemId>: {...} } }
 * The manifest records sha256 + route/viewport + capture environment per
 * baseline, so a reviewer can tell WHAT a baseline depicts and whether it
 * was captured in an environment comparable to the current one (pixel
 * equality across OS/GPU/font stacks is flaky — see visual-verify.ts).
 * A manifest hash that no longer matches the PNG on disk is reported,
 * never silently trusted.
 *
 * Updating baselines is always explicit (`updatePixelBaseline`, driven
 * by `JIN_UPDATE_PIXEL_BASELINES=1` or the caller's option): a missing
 * baseline is a skip (warn mode) or a failure (hard mode), never an
 * auto-created pass — otherwise the first run of any regression would
 * bless itself.
 *
 * PNG decoding is injected (`PngDecoder`): plain Node has no PNG codec
 * in this repo, Electron's nativeImage does. `createElectronPngDecoder`
 * is the production decoder; tests inject a fake over synthetic buffers.
 */

export type PngDecoder = (png: Uint8Array) => Promise<RgbaImage> | RgbaImage;

export interface PixelBaselineEntry {
  /** File name inside the baseline dir, e.g. "root@desktop.png". */
  file: string;
  sha256: string;
  route: string;
  viewport: string;
  width?: number;
  height?: number;
  /** ISO timestamp of the capture that became the baseline. */
  updatedAt: string;
  /** Capture environment fingerprint, e.g. "linux-x64 electron-44". */
  environment: string;
}

export interface PixelBaselineManifest {
  version: 1;
  entries: Record<string, PixelBaselineEntry>;
}

export const PIXEL_BASELINE_MANIFEST = "manifest.json";
export const DEFAULT_PIXEL_BASELINE_DIR = ".jin/frontend-verify-baselines";

/** Baseline file name for a plan item; item ids are already slug-safe. */
export function baselineFileName(itemId: string): string {
  return `${itemId.replace(/[^a-zA-Z0-9@._-]+/g, "-")}.png`;
}

/** Fingerprint of the current capture environment for the manifest. */
export function currentCaptureEnvironment(): string {
  const electron = process.versions.electron;
  return `${process.platform}-${process.arch}${electron ? ` electron-${electron.split(".")[0]}` : " node"}`;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readPixelBaselineManifest(
  dir: string,
): Promise<{ manifest: PixelBaselineManifest; error?: string }> {
  const path = join(dir, PIXEL_BASELINE_MANIFEST);
  if (!existsSync(path)) return { manifest: { version: 1, entries: {} } };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<PixelBaselineManifest>;
    if (parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) {
      return {
        manifest: { version: 1, entries: {} },
        error: `${path} is not a version-1 pixel baseline manifest`,
      };
    }
    return { manifest: { version: 1, entries: parsed.entries } };
  } catch (error) {
    return {
      manifest: { version: 1, entries: {} },
      error: `${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function writeManifest(dir: string, manifest: PixelBaselineManifest): Promise<void> {
  const sorted: PixelBaselineManifest = {
    version: 1,
    entries: Object.fromEntries(
      Object.entries(manifest.entries).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  const path = join(dir, PIXEL_BASELINE_MANIFEST);
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(sorted, null, 2)}\n`);
  await rename(tmp, path);
}

/**
 * Record `png` as the baseline for `item` (explicit update only).
 * Writes the PNG and manifest entry atomically enough for a committed
 * directory: PNG first, then manifest via tmp+rename.
 */
export async function updatePixelBaseline(input: {
  dir: string;
  item: ScreenshotPlanItem;
  png: Uint8Array;
  /** Decoded dimensions when known (from the decoder); optional. */
  size?: { width: number; height: number };
  environment?: string;
  now?: Date;
}): Promise<PixelBaselineEntry> {
  await mkdir(input.dir, { recursive: true });
  const file = baselineFileName(input.item.id);
  const tmp = join(input.dir, `${file}.tmp-${process.pid}`);
  await writeFile(tmp, input.png);
  await rename(tmp, join(input.dir, file));
  const entry: PixelBaselineEntry = {
    file,
    sha256: sha256(input.png),
    route: input.item.routePath,
    viewport: input.item.viewport.name,
    ...(input.size ? { width: input.size.width, height: input.size.height } : {}),
    updatedAt: (input.now ?? new Date()).toISOString(),
    environment: input.environment ?? currentCaptureEnvironment(),
  };
  const { manifest } = await readPixelBaselineManifest(input.dir);
  manifest.entries[input.item.id] = entry;
  await writeManifest(input.dir, manifest);
  return entry;
}

/**
 * Compare a fresh capture with its baseline and produce a check named
 * `pixel:<itemId>`. Missing baseline / undecodable PNG / dimension
 * mismatch: `skip` in warn mode (advisory layer must not block on its
 * own setup), `fail` in hard mode (a hard gate with no baseline gates
 * nothing). Mode "off" short-circuits before touching disk.
 */
export async function comparePixelBaseline(input: {
  dir: string;
  item: ScreenshotPlanItem;
  png: Uint8Array;
  mode?: PixelDiffMode;
  threshold?: number;
  channelTolerance?: number;
  decodePng: PngDecoder;
  environment?: string;
}): Promise<ImplementationCheck> {
  const { item } = input;
  const mode = input.mode ?? "warn";
  const name = `pixel:${item.id}`;
  const setupProblem = (detail: string): ImplementationCheck => ({
    name,
    status: mode === "hard" ? "fail" : "skip",
    detail,
  });
  if (mode === "off") {
    return { name, status: "skip", detail: `${item.id}: pixel diff disabled (mode "off")` };
  }
  const { manifest, error: manifestError } = await readPixelBaselineManifest(input.dir);
  if (manifestError) return setupProblem(`${item.id}: ${manifestError}`);
  const entry = manifest.entries[item.id];
  const baselinePath = join(input.dir, entry?.file ?? baselineFileName(item.id));
  if (!entry || !existsSync(baselinePath)) {
    return setupProblem(
      `${item.id}: no pixel baseline at ${baselinePath}; capture one explicitly ` +
        "(JIN_UPDATE_PIXEL_BASELINES=1) in the same environment, then commit the baseline dir. " +
        "A missing baseline is never auto-created during verification.",
    );
  }
  const baselinePng = await readFile(baselinePath);
  const notes: string[] = [];
  if (sha256(baselinePng) !== entry.sha256) {
    notes.push(
      "baseline PNG hash differs from manifest (file edited outside the update flow); comparing anyway",
    );
  }
  const environment = input.environment ?? currentCaptureEnvironment();
  if (entry.environment !== environment) {
    notes.push(
      `baseline captured in ${entry.environment}, current environment is ${environment}; ` +
        "cross-environment pixel diffs are flaky (fonts/GPU/DPR)",
    );
  }
  let diff;
  try {
    const [baseline, candidate] = await Promise.all([
      input.decodePng(new Uint8Array(baselinePng)),
      input.decodePng(input.png),
    ]);
    diff = pixelDiffRatio(baseline, candidate, { channelTolerance: input.channelTolerance });
  } catch (error) {
    return setupProblem(
      `${item.id}: pixel comparison could not run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const evaluation = evaluatePixelDiff({
    itemId: item.id,
    diff,
    mode,
    threshold: input.threshold,
  });
  return {
    name,
    status: evaluation.status,
    detail: notes.length > 0 ? `${evaluation.detail}; ${notes.join("; ")}` : evaluation.detail,
  };
}

/**
 * Production PNG decoder over Electron nativeImage. Throws a named error
 * outside the Electron main process so callers can skip/fail honestly
 * instead of pretending pixels were compared. nativeImage bitmaps are
 * BGRA; channels are swapped to the RGBA layout pixelDiffRatio expects.
 */
export function createElectronPngDecoder(): PngDecoder {
  return async (png) => {
    if (!process.versions.electron) {
      throw new Error(
        "PNG decoding needs Electron nativeImage (not running in the Electron main process)",
      );
    }
    const electron = (await import("electron")) as unknown as typeof Electron;
    const image = electron.nativeImage.createFromBuffer(Buffer.from(png));
    if (image.isEmpty()) throw new Error("nativeImage could not decode the PNG (empty image)");
    const { width, height } = image.getSize();
    const bitmap = image.toBitmap();
    const data = new Uint8Array(bitmap.length);
    for (let i = 0; i + 3 < bitmap.length; i += 4) {
      data[i] = bitmap[i + 2];
      data[i + 1] = bitmap[i + 1];
      data[i + 2] = bitmap[i];
      data[i + 3] = bitmap[i + 3];
    }
    return { width, height, data };
  };
}
