// Temporary verification: prove the Welcome hero line renders the accent word
// (the "diff" / "差异" that was being dropped) in both languages, matching the
// Stitch welcome screen "Review the intent, not the diff."
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vite-plus/test";
import { translate } from "../../shared/i18n";

/** Exact hero computation from WelcomeScreen.tsx. */
function heroMarkup(language: "en" | "zh"): string {
  const heroLine = translate(language, "welcome.heroLine2", { accent: "\u0001" });
  const [heroBefore, heroAfter = ""] = heroLine.split("\u0001");
  const heroAccent = translate(language, "welcome.heroAccent");
  return renderToStaticMarkup(
    <h1>
      {translate(language, "welcome.heroLine1")}
      <br />
      {heroBefore}
      <span className="accent">{heroAccent}</span>
      {heroAfter}
    </h1>,
  );
}

describe("Welcome hero line (Stitch alignment)", () => {
  it("keeps the accent word in English", () => {
    const html = heroMarkup("en");
    // Full intended line: "Review the intent, not the diff."
    const plain = html.replace(/<[^>]+>/g, "");
    expect(plain).toBe("Review the intent,not the diff.");
    expect(html).toContain('class="accent">diff</span>');
    expect(html).not.toContain("\u0001");
  });

  it("keeps the accent word in Chinese (the previously-missing character)", () => {
    const html = heroMarkup("zh");
    const plain = html.replace(/<[^>]+>/g, "");
    // Full intended line: 审意图，而非 diff。
    expect(plain).toBe("审意图，而非 diff。");
    expect(html).toContain('class="accent">diff</span>');
    expect(html).not.toContain("\u0001");
  });
});
