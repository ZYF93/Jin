/**
 * Chat attachment + history limits shared by renderer and main process, so
 * the composer can warn about the exact caps the backend enforces instead
 * of silently dropping files (issue 19/23).
 */

/** Hard cap on persisted chat messages; older ones are trimmed with notice. */
export const MAX_CHAT_MESSAGES = 240;
/** Max images per turn. */
export const MAX_CHAT_IMAGES = 6;
/** Max decoded bytes per image (4 MiB). */
export const MAX_CHAT_IMAGE_BYTES = 4 * 1024 * 1024;

export interface AttachmentCandidate {
  name: string;
  size: number;
  type: string;
}

export type AttachmentRejectionReason = "count" | "size" | "type";

export interface AttachmentSelection<T extends AttachmentCandidate> {
  accepted: T[];
  rejected: Array<{ file: T; reason: AttachmentRejectionReason }>;
}

/**
 * Split picked files into accepted/rejected against the shared caps.
 * Nothing is dropped silently: every rejection carries its reason so the
 * composer can name the file and the limit it hit.
 */
export function selectAttachments<T extends AttachmentCandidate>(
  picked: readonly T[],
  existingCount: number,
  limits: { maxCount?: number; maxBytes?: number } = {},
): AttachmentSelection<T> {
  const maxCount = limits.maxCount ?? MAX_CHAT_IMAGES;
  const maxBytes = limits.maxBytes ?? MAX_CHAT_IMAGE_BYTES;
  const accepted: T[] = [];
  const rejected: AttachmentSelection<T>["rejected"] = [];
  for (const file of picked) {
    if (!file.type.startsWith("image/")) {
      rejected.push({ file, reason: "type" });
    } else if (file.size > maxBytes) {
      rejected.push({ file, reason: "size" });
    } else if (existingCount + accepted.length >= maxCount) {
      rejected.push({ file, reason: "count" });
    } else {
      accepted.push(file);
    }
  }
  return { accepted, rejected };
}

/** Decoded byte length of a base64 data URL payload, or null if malformed. */
export function dataUrlByteLength(value: string): number | null {
  const match = /^data:[^;,]*;base64,([A-Za-z0-9+/=\s]+)$/.exec(value.trim());
  if (!match) return null;
  const payload = (match[1] as string).replace(/\s+/g, "");
  if (payload.length % 4 !== 0) return null;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, (payload.length / 4) * 3 - padding);
}

export function isImageDataUrl(value: string): boolean {
  return /^data:image\/[a-z0-9.+-]+;base64,/i.test(value.trim());
}

const IMAGE_REF_PATTERN = /^\.jin\/cache\/images\/([A-Za-z0-9._-]+)$/;

/**
 * Chat messages store project-relative image paths
 * (`.jin/cache/images/<hash>.<ext>`), never data URLs: the bytes live in a
 * file, so chat.json and every AppState broadcast stay small. Legacy
 * messages may still carry data URLs; those render as-is until migrated.
 */
export function chatImageFileName(ref: string): string | null {
  const match = IMAGE_REF_PATTERN.exec(ref.trim());
  const name = match?.[1];
  if (!name || name.includes("..")) return null;
  return name;
}

export function isStoredChatImageRef(ref: string): boolean {
  return chatImageFileName(ref) !== null;
}

/** Renderer URL for a stored image ref, served by the main-process protocol. */
export function chatImageUrl(ref: string): string | null {
  if (isImageDataUrl(ref)) return ref;
  const name = chatImageFileName(ref);
  return name ? `jin-image://chat/${encodeURIComponent(name)}` : null;
}

/**
 * Trim a message list to the cap, reporting how many were dropped so the
 * UI can say history was truncated instead of silently losing the head.
 */
export function trimChatMessages<T>(
  messages: readonly T[],
  max = MAX_CHAT_MESSAGES,
): { messages: T[]; dropped: number } {
  if (messages.length <= max) return { messages: [...messages], dropped: 0 };
  return { messages: messages.slice(-max), dropped: messages.length - max };
}

export interface DisplayCheck {
  name: string;
  status: string;
  detail: string;
}

/**
 * Checks ordered for display: failures first, then skips, then passes
 * (stable within a status). Slicing the raw list hid failures behind the
 * first four rows; ordering first means a capped view always shows them.
 */
export function orderChecksForDisplay<T extends DisplayCheck>(checks: readonly T[]): T[] {
  const rank = (status: string): number => (status === "fail" ? 0 : status === "skip" ? 1 : 2);
  return checks
    .map((check, index) => ({ check, index }))
    .sort((a, b) => rank(a.check.status) - rank(b.check.status) || a.index - b.index)
    .map(({ check }) => check);
}

export function visibleChecks<T extends DisplayCheck>(
  checks: readonly T[],
  limit = 4,
): { visible: T[]; hidden: number; hiddenFailures: number } {
  const ordered = orderChecksForDisplay(checks);
  const visible = ordered.slice(0, Math.max(0, limit));
  const rest = ordered.slice(visible.length);
  return {
    visible,
    hidden: rest.length,
    hiddenFailures: rest.filter((check) => check.status === "fail").length,
  };
}
