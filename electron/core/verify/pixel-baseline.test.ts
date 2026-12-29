import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  baselineFileName,
  comparePixelBaseline,
  readPixelBaselineManifest,
  updatePixelBaseline,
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
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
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
