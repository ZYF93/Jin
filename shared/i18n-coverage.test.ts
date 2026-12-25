import { describe, expect, it } from "vite-plus/test";
import { analyzeI18nCoverage, parseDictionaryKeys } from "./i18n-coverage";

describe("parseDictionaryKeys", () => {
  it("splits en and zh blocks", () => {
    const source = [
      "const en = {",
      '  "common.save": "Save",',
      '  "chat.send": "Send",',
      "} as const;",
      "const zh: Record<MessageKey, string> = {",
      '  "common.save": "保存",',
      "};",
    ].join("\n");
    expect(parseDictionaryKeys(source)).toEqual({
      en: ["common.save", "chat.send"],
      zh: ["common.save"],
    });
  });
});

describe("analyzeI18nCoverage", () => {
  it("counts literals, dynamic prefixes and orphans", () => {
    const report = analyzeI18nCoverage(
      ["common.save", "operation.scan", "operation.undo", "dead.key"],
      ['t("common.save");', "t(`operation.${kind}` as MessageKey);"],
    );
    expect(report.literal).toEqual(["common.save"]);
    expect(report.dynamicPrefixes).toEqual(["operation."]);
    expect(report.dynamic).toEqual(["operation.scan", "operation.undo"]);
    expect(report.orphans).toEqual(["dead.key"]);
    expect(report.coverage).toBeCloseTo(3 / 4);
  });

  it("a literal reference wins over a dynamic prefix", () => {
    const report = analyzeI18nCoverage(
      ["status.approved"],
      ['t("status.approved"); t(`status.${reason}`);'],
    );
    expect(report.literal).toEqual(["status.approved"]);
    expect(report.dynamic).toEqual([]);
    expect(report.coverage).toBe(1);
  });

  it("empty dictionary is full coverage, not NaN", () => {
    expect(analyzeI18nCoverage([], []).coverage).toBe(1);
  });
});
