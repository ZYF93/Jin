import { describe, expect, it } from "vite-plus/test";
import {
  buildVisionVerifyInput,
  evaluatePixelDiff,
  parseVisionVerdict,
  pixelDiffRatio,
  planScreenshots,
  visionVerdictToCheck,
  type RgbaImage,
} from "./visual-verify";

describe("planScreenshots", () => {
  it("plans desktop+mobile per route with deterministic ids and urls", () => {
    const plan = planScreenshots({
      routes: [{ path: "/" }, { path: "/settings/profile", expectText: ["Profile"] }],
      baseUrl: "http://127.0.0.1:5173/",
    });
    expect(plan.warnings).toEqual([]);
    expect(plan.items.map((i) => i.id)).toEqual([
      "root@desktop",
      "root@mobile",
      "settings-profile@desktop",
      "settings-profile@mobile",
    ]);
    expect(plan.items[2].url).toBe("http://127.0.0.1:5173/settings/profile");
    expect(plan.items[2].fileName).toBe("settings-profile@desktop.png");
    expect(plan.items[2].expectText).toEqual(["Profile"]);
    expect(plan.items[0].settle.freezeAnimations).toBe(true);
  });

  it("dedupes routes, skips bad paths and unknown viewports with warnings", () => {
    const plan = planScreenshots({
      routes: [
        { path: "/a" },
        { path: "/a" },
        { path: "relative" },
        { path: "/b", viewports: ["mobile", "watch"] },
      ],
    });
    expect(plan.items.map((i) => i.id)).toEqual(["a@desktop", "a@mobile", "b@mobile"]);
    expect(plan.warnings.join("\n")).toContain("duplicate route");
    expect(plan.warnings.join("\n")).toContain('unknown viewport "watch"');
  });

  it("disambiguates slug collisions between distinct routes", () => {
    const plan = planScreenshots({
      routes: [
        { path: "/a-b" },
        { path: "/a/b" },
        { path: "/a_b" },
        { path: "/设置" },
        { path: "/用户" },
      ],
      viewports: undefined,
    });
    const ids = plan.items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("root@desktop");
  });

  it("caps the plan size", () => {
    const routes = Array.from({ length: 10 }, (_, i) => ({ path: `/r${i}` }));
    const plan = planScreenshots({ routes, maxItems: 3 });
    expect(plan.items).toHaveLength(3);
    expect(plan.warnings.join("\n")).toContain("capped at 3");
  });
});

describe("vision input + verdict", () => {
  const item = planScreenshots({ routes: [{ path: "/login", expectText: ["Sign in"] }] }).items[1];

  it("assembles a checklist including route expectations and criteria", () => {
    const input = buildVisionVerifyInput({
      item,
      criteria: ["Logo is visible"],
      domSummary: "[error] x",
    });
    expect(input.itemId).toBe("login@mobile");
    expect(input.userPrompt).toContain('The text "Sign in" is visible');
    expect(input.userPrompt).toContain("Logo is visible");
    expect(input.userPrompt).toContain("DOM checks already reported");
    expect(input.systemPrompt).toContain('"pass"');
  });

  it("parses fenced/prose-wrapped JSON and fails closed on garbage", () => {
    expect(parseVisionVerdict('```json\n{"pass":true,"issues":[]}\n```').pass).toBe(true);
    const failing = parseVisionVerdict(
      'Here: {"pass":false,"issues":[{"severity":"error","detail":"blank"}]}',
    );
    expect(failing.pass).toBe(false);
    expect(failing.issues[0].detail).toBe("blank");
    // error issue overrides pass=true
    expect(
      parseVisionVerdict('{"pass":true,"issues":[{"severity":"error","detail":"x"}]}').pass,
    ).toBe(false);
    expect(parseVisionVerdict("looks fine to me").parseError).toBeTruthy();
    expect(parseVisionVerdict('{"issues":[]}').parseError).toBeTruthy();
    expect(visionVerdictToCheck(item, parseVisionVerdict("nope")).status).toBe("fail");
  });
});

function image(width: number, height: number, fill: number): RgbaImage {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(fill) };
}

describe("pixel diff", () => {
  it("computes ratio beyond channel tolerance", () => {
    const a = image(2, 2, 100);
    const b = image(2, 2, 100);
    b.data[0] = 200; // one pixel, big delta
    b.data[4] = 108; // one pixel, within default tolerance 16
    const diff = pixelDiffRatio(a, b);
    expect(diff.differingPixels).toBe(1);
    expect(diff.ratio).toBe(0.25);
    expect(diff.maxChannelDelta).toBe(100);
  });

  it("throws on dimension mismatch instead of guessing", () => {
    expect(() => pixelDiffRatio(image(2, 2, 0), image(3, 2, 0))).toThrow(/dimension mismatch/);
  });

  it("defaults to advisory; hard gate requires an explicit threshold", () => {
    const diff = { ratio: 0.05, differingPixels: 5, totalPixels: 100, maxChannelDelta: 255 };
    expect(evaluatePixelDiff({ itemId: "x@mobile", diff }).status).toBe("warn");
    expect(evaluatePixelDiff({ itemId: "x@mobile", diff, mode: "hard" }).status).toBe("fail");
    expect(
      evaluatePixelDiff({ itemId: "x@mobile", diff, mode: "hard", threshold: 0.01 }).status,
    ).toBe("fail");
    expect(
      evaluatePixelDiff({ itemId: "x@mobile", diff, mode: "hard", threshold: 0.1 }).status,
    ).toBe("pass");
    expect(evaluatePixelDiff({ itemId: "x@mobile", diff, mode: "off" }).status).toBe("skip");
    const warned = evaluatePixelDiff({ itemId: "x@mobile", diff, threshold: 0.01 });
    expect(warned.status).toBe("warn");
    expect(warned.detail).toContain("advisory");
    expect(warned.detail).toContain("not a pass");
    // 100% difference in warn mode is still warn, never pass (M1).
    expect(
      evaluatePixelDiff({
        itemId: "x@mobile",
        diff: { ratio: 1, differingPixels: 100, totalPixels: 100, maxChannelDelta: 255 },
        threshold: 0.01,
      }).status,
    ).toBe("warn");
    // Identical capture with no threshold is the only advisory pass.
    expect(
      evaluatePixelDiff({
        itemId: "x@mobile",
        diff: { ratio: 0, differingPixels: 0, totalPixels: 100, maxChannelDelta: 0 },
      }).status,
    ).toBe("pass");
  });
});
