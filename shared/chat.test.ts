import { describe, expect, it } from "vite-plus/test";
import {
  MAX_CHAT_IMAGE_BYTES,
  chatImageUrl,
  dataUrlByteLength,
  selectAttachments,
  trimChatMessages,
  visibleChecks,
} from "./chat";

describe("attachment selection", () => {
  it("rejects count/size/type explicitly instead of silently dropping", () => {
    const files = [
      { name: "a.png", size: 10, type: "image/png" },
      { name: "big.png", size: MAX_CHAT_IMAGE_BYTES + 1, type: "image/png" },
      { name: "doc.pdf", size: 10, type: "application/pdf" },
      { name: "b.png", size: 10, type: "image/png" },
    ];
    const { accepted, rejected } = selectAttachments(files, 5);
    expect(accepted.map((file) => file.name)).toEqual(["a.png"]);
    expect(rejected.map((entry) => `${entry.file.name}:${entry.reason}`)).toEqual([
      "big.png:size",
      "doc.pdf:type",
      "b.png:count",
    ]);
  });

  it("measures data URL bytes and builds image urls", () => {
    const dataUrl = `data:image/png;base64,${Buffer.from("hello").toString("base64")}`;
    expect(dataUrlByteLength(dataUrl)).toBe(5);
    expect(dataUrlByteLength("data:image/png;base64,!!!")).toBeNull();
    expect(chatImageUrl(".jin/cache/images/abc.png")).toBe("jin-image://chat/abc.png");
    expect(chatImageUrl(dataUrl)).toBe(dataUrl);
    expect(chatImageUrl("../../etc/passwd")).toBeNull();
    expect(chatImageUrl(".jin/cache/images/../secret.png")).toBeNull();
  });

  it("trims chat history with a dropped count", () => {
    const messages = Array.from({ length: 245 }, (_, index) => index);
    const trimmed = trimChatMessages(messages);
    expect(trimmed.messages).toHaveLength(240);
    expect(trimmed.dropped).toBe(5);
    expect(trimmed.messages[0]).toBe(5);
  });

  it("visible checks surface failures before the cap", () => {
    const checks = [
      { name: "a", status: "pass", detail: "" },
      { name: "b", status: "pass", detail: "" },
      { name: "c", status: "pass", detail: "" },
      { name: "d", status: "pass", detail: "" },
      { name: "e", status: "fail", detail: "boom" },
      { name: "f", status: "skip", detail: "" },
    ];
    const { visible, hidden, hiddenFailures } = visibleChecks(checks, 4);
    expect(visible[0]?.name).toBe("e");
    expect(visible.map((check) => check.name)).toContain("f");
    expect(hidden).toBe(2);
    expect(hiddenFailures).toBe(0);
  });
});
