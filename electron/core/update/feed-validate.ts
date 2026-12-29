import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
/**
 * Local generic-feed validation (D22). The feed URL is already configurable
 * (Settings + JIN_UPDATE_FEED_URL, generic provider). What was missing is a
 * way to prove a self-hosted feed directory is actually consumable by
 * electron-updater before pointing users at it: latest*.yml parses, every
 * referenced file exists with the recorded size, and its sha512 (base64,
 * electron-builder format) matches. Hosting decision: see docs/update-feed.md
 * — default stays GitHub Releases; generic hosting is the user's call.
 */
export interface FeedFileEntry {
  url: string;
  sha512: string | null;
  size: number | null;
}
export interface FeedManifest {
  version: string | null;
  files: FeedFileEntry[];
  path: string | null;
  sha512: string | null;
}
export function parseFeedManifest(text: string): FeedManifest {
  const manifest: FeedManifest = { version: null, files: [], path: null, sha512: null };
  let current: FeedFileEntry | null = null;
  let inFiles = false;
  for (const line of text.split(/\r?\n/)) {
    const top = line.match(/^(\w+):\s*(.*)$/);
    if (top && !line.startsWith(" ")) {
      inFiles = top[1] === "files";
      if (top[1] === "version")
        manifest.version = top[2].trim().replace(/^['"]|['"]$/g, "") || null;
      if (top[1] === "path") manifest.path = top[2].trim();
      if (top[1] === "sha512") manifest.sha512 = top[2].trim();
      continue;
    }
    if (!inFiles) continue;
    const url = line.match(/^\s*-\s*url:\s*(\S+)/);
    if (url) {
      current = { url: url[1], sha512: null, size: null };
      manifest.files.push(current);
      continue;
    }
    if (!current) continue;
    const sha = line.match(/^\s+sha512:\s*(\S+)/);
    if (sha) current.sha512 = sha[1];
    const size = line.match(/^\s+size:\s*(\d+)/);
    if (size) current.size = Number(size[1]);
  }
  return manifest;
}
export interface FeedValidation {
  ok: boolean;
  problems: string[];
  manifest: FeedManifest | null;
  ymlFile: string;
}
export function sha512Base64(path: string): string {
  return createHash("sha512").update(readFileSync(path)).digest("base64");
}
export function validateGenericFeedDir(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): FeedValidation {
  const ymlFile =
    platform === "darwin"
      ? "latest-mac.yml"
      : platform === "linux"
        ? "latest-linux.yml"
        : "latest.yml";
  const problems: string[] = [];
  const ymlPath = join(dir, ymlFile);
  if (!existsSync(ymlPath))
    return { ok: false, problems: [`${ymlFile} missing in ${dir}`], manifest: null, ymlFile };
  const manifest = parseFeedManifest(readFileSync(ymlPath, "utf8"));
  if (!manifest.version) problems.push(`${ymlFile} has no version:`);
  if (manifest.files.length === 0) problems.push(`${ymlFile} lists no files:`);
  for (const entry of manifest.files) {
    const file = join(dir, basename(decodeURIComponent(entry.url)));
    if (!existsSync(file)) {
      problems.push(`referenced file missing: ${entry.url}`);
      continue;
    }
    if (entry.size !== null && statSync(file).size !== entry.size)
      problems.push(
        `size mismatch for ${entry.url}: yml=${entry.size} actual=${statSync(file).size}`,
      );
    if (!entry.sha512) problems.push(`no sha512 recorded for ${entry.url}`);
    else if (sha512Base64(file) !== entry.sha512) problems.push(`sha512 mismatch for ${entry.url}`);
  }
  return { ok: problems.length === 0, problems, manifest, ymlFile };
}
/** Feed URL policy: https anywhere; http only for localhost self-host tests. */
export function feedUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "not a valid URL";
  }
  if (url.username || url.password) return "update feed URL must not carry embedded credentials";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return null;
  return "update feed must be https (http only for localhost); a plain-http feed lets a network attacker substitute installers";
}
