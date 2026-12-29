import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { ChatMessage } from "../../../shared/ipc";
import {
  extractMentionPaths,
  mentionContext,
  migrateMessageImages,
  prepareChatImages,
  resolveChatImagePath,
  storeChatImage,
} from "./chat-input";

const root = join(tmpdir(), `jin-chat-input-${process.pid}`);
const cacheDir = join(root, ".jin", "cache");
const pngDataUrl = `data:image/png;base64,${Buffer.from("fake-png-bytes").toString("base64")}`;

beforeEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(root, "src"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("chat image storage", () => {
  it("stores a data URL as a file and returns only a ref", () => {
    const ref = storeChatImage(cacheDir, pngDataUrl);
    expect(ref).toMatch(/^\.jin\/cache\/images\/[a-f0-9]+\.png$/);
    const absolute = resolveChatImagePath(cacheDir, ref as string);
    expect(absolute).not.toBeNull();
    expect(readFileSync(absolute as string, "utf8")).toBe("fake-png-bytes");
    // Same bytes dedupe to the same ref.
    expect(storeChatImage(cacheDir, pngDataUrl)).toBe(ref);
  });

  it("rejects oversized and non-image data URLs", () => {
    const big = `data:image/png;base64,${Buffer.alloc(4 * 1024 * 1024 + 3).toString("base64")}`;
    expect(storeChatImage(cacheDir, big)).toBeNull();
    expect(storeChatImage(cacheDir, "data:text/plain;base64,aGk=")).toBeNull();
  });

  it("prepareChatImages reports count/size/type rejections and stores refs", () => {
    const prepared = prepareChatImages(
      [pngDataUrl, "data:text/plain;base64,aGk=", "missing.png", ...Array(6).fill(pngDataUrl)],
      { root, cacheDir },
    );
    expect(prepared.refs.length).toBeGreaterThan(0);
    expect(prepared.refs.every((ref) => !ref.startsWith("data:"))).toBe(true);
    expect(prepared.dataUrls).toHaveLength(prepared.refs.length);
    expect(prepared.rejected.join("\n")).toMatch(/not a readable image/);
    expect(prepared.rejected.join("\n")).toMatch(/not found/);
    expect(prepared.rejected.join("\n")).toMatch(/limit/);
  });

  it("migrates legacy data URLs and placeholders unmigratable ones", () => {
    const messages: ChatMessage[] = [
      {
        id: "1",
        role: "user",
        kind: "text",
        content: "look",
        images: [pngDataUrl, "data:image/png;base64,!!!invalid!!!"],
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "2",
        role: "user",
        kind: "text",
        content: "plain",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ];
    const migration = migrateMessageImages(messages, cacheDir);
    expect(migration.migrated).toBe(1);
    expect(migration.failed).toBe(1);
    const images = migration.messages[0]?.images ?? [];
    expect(images[0]).toMatch(/^\.jin\/cache\/images\//);
    expect(images[1]).toMatch(/missing-[a-f0-9]+\.png$/);
    expect(existsSync(resolveChatImagePath(cacheDir, images[0] as string) as string)).toBe(true);
    expect(migration.messages[1]).toBe(messages[1]);
  });
});

describe("@file mentions", () => {
  it("extracts paths and reads real content with bounds", () => {
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    expect(extractMentionPaths("see @src/a.ts and @src/a.ts, plus @nope.ts")).toEqual([
      "src/a.ts",
      "nope.ts",
    ]);
    const context = mentionContext("explain @src/a.ts and @nope.ts", root);
    expect(context.included).toEqual(["src/a.ts"]);
    expect(context.block).toContain("export const a = 1;");
    expect(context.block).toContain("nope.ts (not found)");
  });

  it("refuses mentions escaping the project", () => {
    const context = mentionContext("read @../secret.txt", root);
    expect(context.included).toEqual([]);
    expect(context.skipped.join(" ")).toMatch(/outside project|not found/);
  });
});
