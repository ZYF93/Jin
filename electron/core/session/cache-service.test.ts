import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { SessionCacheService, type CacheNotice } from "./cache-service";
describe("D41 SessionCacheService", () => {
  it("empty-project marker persists once and is detected", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-cache-svc-"));
    try {
      const notices: CacheNotice[] = [];
      const service = new SessionCacheService(root, (n) => notices.push(n));
      expect(service.hasEmptyProjectMarker()).toBe(false);
      service.persistEmptyProjectMarker();
      service.persistEmptyProjectMarker();
      expect(service.hasEmptyProjectMarker()).toBe(true);
      expect(existsSync(join(root, ".jin", "cache", "empty-project.json"))).toBe(true);
      expect(notices).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("checkpoint round-trips through the service", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-cache-svc-"));
    try {
      const service = new SessionCacheService(root, () => undefined);
      const before = service.readCheckpoint();
      expect(before).toBeTruthy();
      service.writeCheckpoint([], undefined);
      expect(service.readCheckpoint()).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("L13 empty-project marker validation", () => {
  it("directory / corrupt / wrong-version markers do not unlock", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "jin-cache-svc-"));
    try {
      const service = new SessionCacheService(root, () => undefined);
      const markerDir = join(root, ".jin", "cache");
      mkdirSync(join(markerDir, "empty-project.json"), { recursive: true });
      expect(service.hasEmptyProjectMarker()).toBe(false);
      rmSync(join(markerDir, "empty-project.json"), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      writeFileSync(join(markerDir, "empty-project.json"), "{nope", "utf8");
      expect(service.hasEmptyProjectMarker()).toBe(false);
      writeFileSync(join(markerDir, "empty-project.json"), JSON.stringify({ version: 99 }), "utf8");
      expect(service.hasEmptyProjectMarker()).toBe(false);
      writeFileSync(join(markerDir, "empty-project.json"), JSON.stringify({ version: 1 }), "utf8");
      expect(service.hasEmptyProjectMarker()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
