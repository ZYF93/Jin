import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  baselineFileName,
  comparePixelBaseline,
  readPixelBaselineManifest,
  updatePixelBaseline,
  updatePixelBaselines,
  withOneShotPixelUpdate,
  type PngDecoder,
} from "./pixel-baseline";
import { planScreenshots, type RgbaImage } from "./visual-verify";

const item = planScreenshots({ routes: [{ path: "/settings" }] }).items[0];

/** Synthetic "PNG": [width, height, ...RGBA]. Decoder mirrors the layout. */
function fakePng(width: number, height: number, fill: number): Uint8Array {
  return new Uint8Array([width, height, ...Array.from({ length: width * height * 4 }, () => fill)]);
}
const decodePng: PngDecoder = (png): RgbaImage => ({
  width: png[0],
  height: png[1],
  data: png.slice(2),
});

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jin-pixel-baseline-"));
  tempDirs.push(dir);
  return dir;
}

describe("pixel baseline management", () => {
  it("missing baseline skips in warn mode and fails in hard mode, never auto-creates", async () => {
    const dir = await tempDir();
    const warn = await comparePixelBaseline({ dir, item, png: fakePng(2, 2, 0), decodePng });
    expect(warn.status).toBe("skip");
    expect(warn.detail).toContain("JIN_UPDATE_PIXEL_BASELINES=1");
    const hard = await comparePixelBaseline({
      dir,
      item,
      png: fakePng(2, 2, 0),
      mode: "hard",
      threshold: 0.01,
      decodePng,
    });
    expect(hard.status).toBe("fail");
    expect(existsSync(join(dir, baselineFileName(item.id)))).toBe(false);
  });

  it("update writes PNG + manifest, then identical capture passes and changed capture is measured", async () => {
    const dir = await tempDir();
    const entry = await updatePixelBaseline({
      dir,
      item,
      png: fakePng(2, 2, 10),
      size: { width: 2, height: 2 },
      environment: "test-env",
      now: new Date("2026-01-01T00:00:00Z"),
    });
    expect(entry.file).toBe(baselineFileName(item.id));
    expect(entry.route).toBe("/settings");
    const { manifest } = await readPixelBaselineManifest(dir);
    expect(manifest.entries[item.id]?.sha256).toBe(entry.sha256);

    const same = await comparePixelBaseline({
      dir,
      item,
      png: fakePng(2, 2, 10),
      mode: "hard",
      threshold: 0.01,
      decodePng,
      environment: "test-env",
    });
    expect(same.status).toBe("pass");
    expect(same.detail).toContain("0.000%");

    const changed = await comparePixelBaseline({
      dir,
      item,
      png: fakePng(2, 2, 200),
      mode: "hard",
      threshold: 0.01,
      decodePng,
      environment: "other-env",
    });
    expect(changed.status).toBe("fail");
    expect(changed.detail).toContain("100.000%");
    expect(changed.detail).toContain("cross-environment");
  });

  it("reports manifest hash drift and dimension mismatch instead of trusting the file", async () => {
    const dir = await tempDir();
    await updatePixelBaseline({ dir, item, png: fakePng(2, 2, 10), environment: "test-env" });
    // Tamper with the baseline PNG outside the update flow.
    await writeFile(join(dir, baselineFileName(item.id)), fakePng(3, 2, 10));
    const check = await comparePixelBaseline({
      dir,
      item,
      png: fakePng(2, 2, 10),
      mode: "warn",
      threshold: 0.01,
      decodePng,
      environment: "test-env",
    });
    expect(check.status).toBe("skip");
    expect(check.detail).toContain("dimension mismatch");
    const manifestRaw = await readFile(join(dir, "manifest.json"), "utf8");
    expect(manifestRaw).toContain(item.id);
  });
});

describe("pixel diff report (A batch)", () => {
  it("compare returns a report with region stats and hashes", async () => {
    const dir = await tempDir();
    await updatePixelBaseline({ dir, item, png: fakePng(4, 4, 10), environment: "test-env" });
    const candidate = fakePng(4, 4, 10);
    // Flip the top-left pixel only.
    candidate[2] = 250;
    const check = await comparePixelBaseline({
      dir,
      item,
      png: candidate,
      mode: "warn",
      decodePng,
      environment: "test-env",
    });
    expect(check.report).toBeDefined();
    expect(check.report?.differingPixels).toBe(1);
    expect(check.report?.region.bbox).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(check.report?.region.quadrants).toEqual([1, 0, 0, 0]);
    expect(check.report?.region.heatmap).toHaveLength(8);
    expect(check.report?.candidateSha256).toHaveLength(64);
    expect(check.detail).toContain("diff region");
  });
});

describe("warn verdict + atomic batch update (M1/M8)", () => {
  it("over-threshold warn mode maps to skip+warn flag, never pass", async () => {
    const dir = await tempDir();
    await updatePixelBaseline({ dir, item, png: fakePng(2, 2, 10), environment: "test-env" });
    const check = await comparePixelBaseline({
      dir,
      item,
      png: fakePng(2, 2, 200),
      mode: "warn",
      threshold: 0.01,
      decodePng,
      environment: "test-env",
    });
    expect(check.status).toBe("skip");
    expect(check.warn).toBe(true);
    expect(check.detail).toContain("WARN (not a pass)");
    expect(check.report?.status).toBe("warn");
  });

  it("batch update rolls back earlier items when a later rename fails", async () => {
    const dir = await tempDir();
    const other = planScreenshots({ routes: [{ path: "/other" }] }).items[0];
    await updatePixelBaseline({ dir, item, png: fakePng(2, 2, 10), environment: "test-env" });
    const beforePng = await readFile(join(dir, baselineFileName(item.id)));
    const beforeManifest = await readFile(join(dir, "manifest.json"), "utf8");
    // Second target is a directory: its rename must fail mid-batch.
    await mkdir(join(dir, baselineFileName(other.id)));
    await expect(
      updatePixelBaselines({
        dir,
        updates: [
          { item, png: fakePng(2, 2, 99), environment: "test-env" },
          { item: other, png: fakePng(2, 2, 99), environment: "test-env" },
        ],
      }),
    ).rejects.toThrow();
    expect(await readFile(join(dir, baselineFileName(item.id)))).toEqual(beforePng);
    expect(await readFile(join(dir, "manifest.json"), "utf8")).toBe(beforeManifest);
  });

  it("one-shot arming disarms in finally even when the run throws", async () => {
    let armed = true;
    await expect(
      withOneShotPixelUpdate(
        armed,
        () => {
          armed = false;
        },
        async () => {
          throw new Error("verify blew up");
        },
      ),
    ).rejects.toThrow("verify blew up");
    expect(armed).toBe(false);
  });
});
