import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Shared "corrupt file" treatment (dead-end audit batch 3, #8–#15), modeled
 * on constraints.json (refuse to overwrite) and chat.json (back up + tell):
 * when a user-owned state file cannot be parsed, preserve its exact bytes in
 * a `<name>.corrupt-<timestamp>.bak` sibling, surface a warning naming the
 * backup, and refuse writes that would overwrite the original until the user
 * fixes or removes it. The backup is what makes a later explicit reset safe;
 * without it, the next routine save silently destroys the only copy.
 */

export function corruptBackupName(fileName: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${fileName}.corrupt-${stamp}.bak`;
}

/**
 * Write `text` to a fresh `.corrupt-<ts>.bak` sibling of `path` and return
 * the backup's file name. Throws when the backup cannot be written — callers
 * must then keep the original untouched (it is the only copy).
 */
export function backupCorruptFile(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const name = corruptBackupName(basename(path));
    const candidate = attempt === 0 ? name : name.replace(/\.bak$/, `-${attempt}.bak`);
    try {
      // "wx": never clobber an earlier backup from the same millisecond.
      writeFileSync(join(dirname(path), candidate), text, { encoding: "utf8", flag: "wx" });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`Could not create a unique backup name next to ${path}.`);
}

/**
 * Backup-once cache for files that are re-read constantly (hooks.json runs
 * around every tool call, mcp.json on every warnings() poll): the same
 * corrupt content at the same path produces exactly one backup per process,
 * and the cached name is reused in every warning. Changed content (the user
 * edited but it is still broken) gets a fresh backup.
 */
const backupCache = new Map<string, { hash: string; backup: string }>();

export function backupCorruptFileOnce(path: string, text: string): string {
  const hash = createHash("sha256").update(text).digest("hex");
  const cached = backupCache.get(path);
  if (cached && cached.hash === hash) return cached.backup;
  const backup = backupCorruptFile(path, text);
  backupCache.set(path, { hash, backup });
  return backup;
}
