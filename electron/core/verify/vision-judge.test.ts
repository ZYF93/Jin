import { describe, expect, it } from "vite-plus/test";
import type { ProviderConfig } from "../agent/provider";
import {
  createProviderVisionJudge,
  judgeScreenshot,
  pngDataUrl,
  visionCapabilityFor,
  visionNotJudgedCheck,
} from "./vision-judge";
import { planScreenshots } from "./visual-verify";

const item = planScreenshots({ routes: [{ path: "/", expectText: ["Hello"] }] }).items[0];
const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

describe("vision judge wiring", () => {
  it("attaches the screenshot as a data-URL image part and parses the verdict", async () => {
    let seen: { system: string; user: string; images: readonly { dataUrl: string }[] } | null =
      null;
    const judge = createProviderVisionJudge({
      provider: {
        kind: "openai-compatible",
        baseUrl: "https://x/v1",
        model: "m",
      } as ProviderConfig,
      complete: async (_config, system, user, _options, images) => {
        seen = { system, user, images };
        return '{"pass": true, "issues": []}';
      },
    });
    const check = await judgeScreenshot({ judge, item, imagePng: png });
    expect(check.name).toBe(`visual:${item.id}`);
    expect(check.status).toBe("pass");
    expect(seen!.images).toHaveLength(1);
    expect(seen!.images[0].dataUrl).toBe(pngDataUrl(png));
    expect(seen!.images[0].dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(seen!.user).toContain('The text "Hello" is visible');
    expect(seen!.system).toContain('"pass": boolean');
  });

  it("fails closed on judge errors, garbage replies, and empty screenshots", async () => {
    const throwing = await judgeScreenshot({
      judge: async () => {
        throw new Error("model has no vision");
      },
      item,
      imagePng: png,
    });
    expect(throwing.status).toBe("fail");
    expect(throwing.detail).toContain("model has no vision");
    expect(throwing.detail).toContain("failed closed");

    const garbage = await judgeScreenshot({
      judge: async () => "looks fine to me",
      item,
      imagePng: png,
    });
    expect(garbage.status).toBe("fail");

    let called = false;
    const empty = await judgeScreenshot({
      judge: async () => {
        called = true;
        return '{"pass": true, "issues": []}';
      },
      item,
      imagePng: new Uint8Array(),
    });
    expect(empty.status).toBe("fail");
    expect(called).toBe(false);
  });

  it("surfaces error issues from a parsed verdict object", async () => {
    const check = await judgeScreenshot({
      judge: async () => ({
        pass: false,
        issues: [{ severity: "error" as const, detail: "button clipped at right edge" }],
      }),
      item,
      imagePng: png,
    });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("button clipped");
  });
});

describe("vision capability gate (L4)", () => {
  it("text-only model fails closed without calling the judge", async () => {
    let called = false;
    const check = await judgeScreenshot({
      judge: async () => {
        called = true;
        return '{"pass": true, "issues": []}';
      },
      item,
      imagePng: png,
      capability: "text-only",
    });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("text-only");
    expect(called).toBe(false);
    expect(visionCapabilityFor(true)).toBe("vision");
    expect(visionCapabilityFor(false)).toBe("text-only");
    expect(visionCapabilityFor(undefined)).toBe("unknown");
    expect(visionNotJudgedCheck(item, "vision off").status).toBe("skip");
  });
});
