import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import {
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES,
  chatImageFileName,
  dataUrlByteLength,
  isImageDataUrl,
} from "../../../shared/chat";
import type { ChatMessage } from "../../../shared/ipc";

/**
 * Chat image storage + @file mention expansion (mid-change 18).
 *
 * Images are written to `<cache>/images/<sha256>.<ext>` and messages keep
 * only the project-relative ref (`.jin/cache/images/…`), so chat.json and
 * every AppState broadcast stop carrying megabytes of base64. Legacy
 * data-URL messages migrate on load; anything unmigratable becomes a
 * missing-file ref the bubble renders as an explicit placeholder.
 */

export const CHAT_IMAGE_DIR = "images";

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};
const EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};

export function chatImagesDir(cacheDir: string): string {
  return join(cacheDir, CHAT_IMAGE_DIR);
}

export function chatImageRef(fileName: string): string {
  return `.jin/cache/${CHAT_IMAGE_DIR}/${fileName}`;
}

/** Absolute path for a stored ref inside this project's cache, or null. */
export function resolveChatImagePath(cacheDir: string, ref: string): string | null {
  const name = chatImageFileName(ref);
  if (!name) return null;
  const dir = resolve(chatImagesDir(cacheDir));
  const absolute = resolve(dir, name);
  return absolute.startsWith(`${dir}${sep}`) ? absolute : null;
}

export interface ParsedDataUrlImage {
  mime: string;
  ext: string;
  bytes: Buffer;
}

export function parseDataUrlImage(value: string): ParsedDataUrlImage | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(value.trim());
  if (!match) return null;
  const mime = (match[1] as string).toLowerCase();
  const ext = MIME_EXT[mime];
  if (!ext) return null;
  const byteLength = dataUrlByteLength(value);
  if (byteLength === null || byteLength === 0 || byteLength > MAX_CHAT_IMAGE_BYTES) return null;
  const bytes = Buffer.from((match[2] as string).replace(/\s+/g, ""), "base64");
  if (bytes.length === 0 || bytes.length > MAX_CHAT_IMAGE_BYTES) return null;
  return { mime, ext, bytes };
}

/** Persist one data-URL image; returns its project-relative ref or null. */
export function storeChatImage(cacheDir: string, value: string): string | null {
  const parsed = parseDataUrlImage(value);
  if (!parsed) return null;
  const hash = createHash("sha256").update(parsed.bytes).digest("hex").slice(0, 32);
  const fileName = `${hash}.${parsed.ext}`;
  const absolute = join(chatImagesDir(cacheDir), fileName);
  try {
    mkdirSync(dirname(absolute), { recursive: true });
    if (!existsSync(absolute)) {
      const temp = `${absolute}.${process.pid}.tmp`;
      writeFileSync(temp, parsed.bytes);
      renameSync(temp, absolute);
    }
  } catch {
    return null;
  }
  return chatImageRef(fileName);
}

export interface ImageMigration {
  messages: ChatMessage[];
  migrated: number;
  /** Data URLs that could not migrate; replaced by missing-file refs. */
  failed: number;
}

/**
 * Rewrite legacy data-URL image entries to stored refs. Unmigratable
 * entries (corrupt/oversized) become `missing-<hash>.png` refs so the
 * bubble shows an explicit placeholder instead of crashing or silently
 * dropping the attachment.
 */
export function migrateMessageImages(
  messages: readonly ChatMessage[],
  cacheDir: string,
): ImageMigration {
  let migrated = 0;
  let failed = 0;
  const next = messages.map((message) => {
    if (!message.images?.length) return message;
    let changed = false;
    const images = message.images.map((image) => {
      if (!isImageDataUrl(image)) return image;
      changed = true;
      const ref = storeChatImage(cacheDir, image);
      if (ref) {
        migrated += 1;
        return ref;
      }
      failed += 1;
      const hash = createHash("sha256").update(image).digest("hex").slice(0, 16);
      return chatImageRef(`missing-${hash}.png`);
    });
    return changed ? { ...message, images } : message;
  });
  return { messages: next, migrated, failed };
}

export interface PreparedImages {
  /** Stored refs / project paths to persist on the user message. */
  refs: string[];
  /** Data URLs for the vision model, in the same order as refs. */
  dataUrls: Array<{ dataUrl: string; label?: string }>;
  /** Human-readable rejection reasons (never silent). */
  rejected: string[];
}

/**
 * Validate + store incoming turn images. Data URLs are written to files;
 * project-relative paths are checked for existence/size/type and read for
 * the model. Count/size/type violations are reported, not swallowed.
 */
export function prepareChatImages(
  images: readonly string[],
  options: { root: string; cacheDir: string },
): PreparedImages {
  const refs: string[] = [];
  const dataUrls: PreparedImages["dataUrls"] = [];
  const rejected: string[] = [];
  images.forEach((value, index) => {
    const label = `image ${index + 1}`;
    if (refs.length >= MAX_CHAT_IMAGES) {
      rejected.push(`${label}: over the ${MAX_CHAT_IMAGES}-image limit`);
      return;
    }
    if (isImageDataUrl(value) || value.startsWith("data:")) {
      const byteLength = dataUrlByteLength(value);
      if (!isImageDataUrl(value) || byteLength === null) {
        rejected.push(`${label}: not a readable image`);
        return;
      }
      if (byteLength > MAX_CHAT_IMAGE_BYTES) {
        rejected.push(
          `${label}: ${Math.ceil(byteLength / (1024 * 1024))} MB exceeds the ${MAX_CHAT_IMAGE_BYTES / (1024 * 1024)} MB limit`,
        );
        return;
      }
      const ref = storeChatImage(options.cacheDir, value);
      if (!ref) {
        rejected.push(`${label}: could not be stored`);
        return;
      }
      refs.push(ref);
      dataUrls.push({ dataUrl: value, label: ref });
      return;
    }
    // Project-relative path (stored ref or a source-tree image).
    const stored = resolveChatImagePath(options.cacheDir, value);
    const absolute = stored ?? resolve(options.root, value);
    const rootReal = resolve(options.root);
    if (!stored && absolute !== rootReal && !absolute.startsWith(`${rootReal}${sep}`)) {
      rejected.push(`${label}: path escapes the project`);
      return;
    }
    const ext = extname(value).slice(1).toLowerCase();
    const mime = EXT_MIME[ext];
    if (!mime) {
      rejected.push(`${label}: unsupported image type`);
      return;
    }
    try {
      const stat = statSync(absolute);
      if (!stat.isFile()) throw new Error("not a file");
      if (stat.size > MAX_CHAT_IMAGE_BYTES) {
        rejected.push(
          `${label}: ${Math.ceil(stat.size / (1024 * 1024))} MB exceeds the ${MAX_CHAT_IMAGE_BYTES / (1024 * 1024)} MB limit`,
        );
        return;
      }
      refs.push(value);
      dataUrls.push({
        dataUrl: `data:${mime};base64,${readFileSync(absolute).toString("base64")}`,
        label: value,
      });
    } catch {
      rejected.push(`${label}: file not found or unreadable (${value})`);
    }
  });
  return { refs, dataUrls, rejected };
}

/** Read stored/path image refs back into data URLs for later turns. */
export function imageRefsToDataUrls(
  refs: readonly string[],
  options: { root: string; cacheDir: string },
): Array<{ dataUrl: string; label?: string }> {
  return prepareChatImages(refs, options).dataUrls;
}

const MENTION_PATTERN = /(^|\s)@([A-Za-z0-9_./-]+)/g;

/** @path tokens in a request, deduplicated, in first-seen order. */
export function extractMentionPaths(request: string): string[] {
  const paths: string[] = [];
  for (const match of request.matchAll(MENTION_PATTERN)) {
    const path = (match[2] as string).replace(/[.,;:]+$/, "");
    if (path && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

export interface MentionContext {
  block: string;
  included: string[];
  skipped: string[];
}

/**
 * Expand @file mentions into real file content for the planner (the old
 * behavior inserted only the path text while users believed the file was
 * referenced). Bounded: at most 5 files, 20k chars each, text only,
 * project-contained; skipped mentions are named in the block.
 */
export function mentionContext(
  request: string,
  root: string,
  limits: { maxFiles?: number; maxCharsPerFile?: number } = {},
): MentionContext {
  const maxFiles = limits.maxFiles ?? 5;
  const maxChars = limits.maxCharsPerFile ?? 20_000;
  const included: string[] = [];
  const skipped: string[] = [];
  const chunks: string[] = [];
  const rootReal = resolve(root);
  for (const path of extractMentionPaths(request)) {
    if (included.length >= maxFiles) {
      skipped.push(`${path} (mention limit ${maxFiles})`);
      continue;
    }
    const absolute = resolve(rootReal, path);
    if (absolute !== rootReal && !absolute.startsWith(`${rootReal}${sep}`)) {
      skipped.push(`${path} (outside project)`);
      continue;
    }
    try {
      const stat = statSync(absolute);
      if (!stat.isFile()) throw new Error("not a file");
      if (stat.size > 1024 * 1024) {
        skipped.push(`${path} (too large)`);
        continue;
      }
      const content = readFileSync(absolute, "utf8");
      if (content.includes("\0")) {
        skipped.push(`${path} (binary)`);
        continue;
      }
      const clipped =
        content.length > maxChars
          ? `${content.slice(0, maxChars)}\n… [truncated: ${content.length} chars total]`
          : content;
      included.push(path);
      chunks.push(`--- @${path} ---\n${clipped}`);
    } catch {
      skipped.push(`${path} (not found)`);
    }
  }
  if (chunks.length === 0 && skipped.length === 0) return { block: "", included, skipped };
  const block = [
    "Files the user referenced with @mentions (content read from disk):",
    ...chunks,
    ...(skipped.length ? [`Mentions not included: ${skipped.join(", ")}`] : []),
  ].join("\n\n");
  return { block, included, skipped };
}
