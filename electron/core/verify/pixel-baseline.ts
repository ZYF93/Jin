import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type * as Electron from "electron";
import type { ImplementationCheck } from "../../../shared/ledger/types";
import {
  evaluatePixelDiff,
  pixelDiffRatio,
  pixelDiffRegionStats,
  type PixelDiffMode,
  type PixelDiffRegionStats,
  type PixelDiffResult,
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

function manifestText(manifest: PixelBaselineManifest): string {
  const sorted: PixelBaselineManifest = {
    version: 1,
    entries: Object.fromEntries(
      Object.entries(manifest.entries).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

function tmpSuffix(): string {
  return `.tmp-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
}

export interface PixelBaselineUpdate {
  item: ScreenshotPlanItem;
  png: Uint8Array;
  size?: { width: number; height: number };
  environment?: string;
  now?: Date;
}

/**
 * Record baselines all-or-nothing (audit M8). The old per-item flow
 * renamed the PNG into place and only then wrote the manifest, so a
 * manifest failure left a new PNG under an old hash, and a multi-item
 * update that threw halfway left the earlier items blessed. Here every
 * PNG and the manifest are staged to temp files first; renames happen
 * only after all staging succeeded, and any failure during the rename
 * phase rolls every touched file back to its previous bytes (or
 * removes it when it did not exist before).
 */
export async function updatePixelBaselines(input: {
  dir: string;
  updates: readonly PixelBaselineUpdate[];
}): Promise<PixelBaselineEntry[]> {
  if (input.updates.length === 0) return [];
  await mkdir(input.dir, { recursive: true });
  const { manifest, error } = await readPixelBaselineManifest(input.dir);
  if (error) throw new Error(error);
  const entries: PixelBaselineEntry[] = input.updates.map((update) => ({
    file: baselineFileName(update.item.id),
    sha256: sha256(update.png),
    route: update.item.routePath,
    viewport: update.item.viewport.name,
    ...(update.size ? { width: update.size.width, height: update.size.height } : {}),
    updatedAt: (update.now ?? new Date()).toISOString(),
    environment: update.environment ?? currentCaptureEnvironment(),
  }));
  for (const [index, update] of input.updates.entries()) {
    manifest.entries[update.item.id] = entries[index]!;
  }
  interface Staged {
    tmp: string;
    target: string;
    backup: Uint8Array | null;
  }
  const staged: Staged[] = [];
  const stage = async (target: string, bytes: Uint8Array | string): Promise<void> => {
    const tmp = `${target}${tmpSuffix()}`;
    await writeFile(tmp, bytes);
    let backup: Uint8Array | null = null;
    try {
      backup = new Uint8Array(await readFile(target));
    } catch {
      backup = null;
    }
    staged.push({ tmp, target, backup });
  };
  try {
    for (const [index, update] of input.updates.entries()) {
      await stage(join(input.dir, entries[index]!.file), update.png);
    }
    await stage(join(input.dir, PIXEL_BASELINE_MANIFEST), manifestText(manifest));
    const renamed: Staged[] = [];
    try {
      for (const entry of staged) {
        await rename(entry.tmp, entry.target);
        renamed.push(entry);
      }
    } catch (renameError) {
      // Roll back in reverse: restore previous bytes or remove new files.
      for (const entry of [...renamed].reverse()) {
        try {
          if (entry.backup) {
            const rollbackTmp = `${entry.target}${tmpSuffix()}`;
            await writeFile(rollbackTmp, entry.backup);
            await rename(rollbackTmp, entry.target);
          } else {
            await rm(entry.target, { force: true });
          }
        } catch {
          /* best effort; original error still propagates */
        }
      }
      throw renameError;
    }
  } finally {
    await Promise.all(staged.map((entry) => rm(entry.tmp, { force: true }).catch(() => undefined)));
  }
  return entries;
}

/**
 * Record `png` as the baseline for `item` (explicit update only),
 * atomically with its manifest entry (see updatePixelBaselines).
 */
export async function updatePixelBaseline(input: {
  dir: string;
  item: ScreenshotPlanItem;
  png: Uint8Array;
  size?: { width: number; height: number };
  environment?: string;
  now?: Date;
}): Promise<PixelBaselineEntry> {
  const [entry] = await updatePixelBaselines({
    dir: input.dir,
    updates: [
      {
        item: input.item,
        png: input.png,
        size: input.size,
        environment: input.environment,
        now: input.now,
      },
    ],
  });
  return entry!;
}

/**
 * One-shot baseline-update arming (audit M8): the disarm callback runs
 * in a finally, so a failed/cancelled verification cannot leave the
 * toggle armed to bless the next run's screenshots. Session wiring:
 * wrap the verify call that consumed the armed flag with this helper
 * (or an equivalent try/finally) instead of disarming after await.
 */
export async function withOneShotPixelUpdate<T>(
  armed: boolean,
  disarm: () => void,
  run: (updateBaselines: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await run(armed);
  } finally {
    if (armed) disarm();
  }
}

/** Machine-readable diff report persisted next to the screenshots. */
export interface PixelDiffReport {
  itemId: string;
  route: string;
  viewport: string;
  mode: PixelDiffMode;
  threshold: number | null;
  baselinePath: string;
  baselineSha256: string;
  candidateSha256: string;
  environment: string;
  baselineEnvironment: string;
  width: number;
  height: number;
  ratio: number;
  differingPixels: number;
  totalPixels: number;
  maxChannelDelta: number;
  region: PixelDiffRegionStats;
  status: ImplementationCheck["status"] | "warn";
  detail: string;
}

export function buildPixelDiffReport(input: {
  item: ScreenshotPlanItem;
  mode: PixelDiffMode;
  threshold?: number;
  baselinePath: string;
  baselineEntry: PixelBaselineEntry;
  candidatePng: Uint8Array;
  environment: string;
  size: { width: number; height: number };
  diff: PixelDiffResult;
  region: PixelDiffRegionStats;
  status: ImplementationCheck["status"] | "warn";
  detail: string;
}): PixelDiffReport {
  return {
    itemId: input.item.id,
    route: input.item.routePath,
    viewport: input.item.viewport.name,
    mode: input.mode,
    threshold: input.threshold ?? null,
    baselinePath: input.baselinePath,
    baselineSha256: input.baselineEntry.sha256,
    candidateSha256: sha256(input.candidatePng),
    environment: input.environment,
    baselineEnvironment: input.baselineEntry.environment,
    width: input.size.width,
    height: input.size.height,
    ratio: input.diff.ratio,
    differingPixels: input.diff.differingPixels,
    totalPixels: input.diff.totalPixels,
    maxChannelDelta: input.diff.maxChannelDelta,
    region: input.region,
    status: input.status,
    detail: input.detail,
  };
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
}): Promise<ImplementationCheck & { report?: PixelDiffReport; warn?: boolean }> {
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
  let region: PixelDiffRegionStats;
  let size: { width: number; height: number };
  try {
    const [baseline, candidate] = await Promise.all([
      input.decodePng(new Uint8Array(baselinePng)),
      input.decodePng(input.png),
    ]);
    diff = pixelDiffRatio(baseline, candidate, { channelTolerance: input.channelTolerance });
    region = pixelDiffRegionStats(baseline, candidate, {
      channelTolerance: input.channelTolerance,
    });
    size = { width: baseline.width, height: baseline.height };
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
  const detail = notes.length > 0 ? `${evaluation.detail}; ${notes.join("; ")}` : evaluation.detail;
  const bbox = region.bbox
    ? `diff region x=${region.bbox.x} y=${region.bbox.y} ${region.bbox.width}x${region.bbox.height}; ` +
      `quadrants TL/TR/BL/BR=${region.quadrants.join("/")}`
    : "no differing region";
  return {
    name,
    // warn maps to skip (never pass) on the persisted check union (M1);
    // the warn flag + report status keep it distinguishable from a
    // plain not-run skip.
    status: evaluation.status === "warn" ? "skip" : evaluation.status,
    ...(evaluation.status === "warn" ? { warn: true } : {}),
    detail: `${evaluation.status === "warn" ? "WARN (not a pass): " : ""}${detail}; ${bbox}`,
    report: buildPixelDiffReport({
      item,
      mode,
      threshold: input.threshold,
      baselinePath,
      baselineEntry: entry,
      candidatePng: input.png,
      environment,
      size,
      diff,
      region,
      status: evaluation.status,
      detail,
    }),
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
