import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * AGENTS.md rule files. Jin injects two layers into every planning and
 * implementation prompt:
 * - a project-level `AGENTS.md` at the project root (owned by the repo),
 * - a global `AGENTS.md` in the app's userData directory (edited in Settings).
 */

export const AGENTS_MD_FILENAME = "AGENTS.md";

/** Hard budget so a huge rules file cannot blow up every prompt. */
export const MAX_RULES_CHARS = 16_000;
export const MAX_STORED_CHARS = 200_000;

export function globalAgentsMdPath(userDataDir: string): string {
  return join(userDataDir, AGENTS_MD_FILENAME);
}

export function projectAgentsMdPath(root: string): string {
  return join(root, AGENTS_MD_FILENAME);
}

function readAgentsFile(path: string): string {
  if (!existsSync(path)) return "";
  try {
    const content = readFileSync(path, "utf8");
    if (content.includes("\0")) return "";
    return content.length > MAX_RULES_CHARS
      ? `${content.slice(0, MAX_RULES_CHARS)}\n\n… [AGENTS.md truncated after ${MAX_RULES_CHARS} characters]`
      : content;
  } catch {
    return "";
  }
}

/** Prompt-facing read: clipped to the injection budget (see MAX_RULES_CHARS). */
export function readGlobalAgentsMd(userDataDir: string): string {
  return readAgentsFile(globalAgentsMdPath(userDataDir));
}

/**
 * Settings-editor read: the full stored file, never clipped. Feeding the
 * editor the prompt-clipped text meant saving from Settings truncated the
 * original file at 16k and permanently lost everything after it; only
 * prompt injection truncates, the stored file stays whole.
 */
export function readGlobalAgentsMdRaw(userDataDir: string): string {
  const path = globalAgentsMdPath(userDataDir);
  if (!existsSync(path)) return "";
  // Read failure / binary content must not masquerade as an empty file:
  // the editor would show blank and a save would overwrite the original.
  const content = readFileSync(path, "utf8");
  if (content.includes("\0")) {
    throw new Error(`Global AGENTS.md at ${path} contains binary data; refusing to edit it.`);
  }
  return content;
}

export function readProjectAgentsMd(root: string): string {
  return readAgentsFile(projectAgentsMdPath(root));
}

/**
 * Overwrite the global rules file; returns the absolute path written.
 * Content over the storage cap is refused, never silently sliced — the
 * user shortens it explicitly instead of losing the tail unknowingly.
 * Writes are atomic (tmp + rename).
 */
export function writeGlobalAgentsMd(userDataDir: string, content: string): string {
  if (content.length > MAX_STORED_CHARS) {
    throw new Error(
      `Global AGENTS.md is ${content.length} characters, over the ${MAX_STORED_CHARS}-character ` +
        `storage limit; shorten it and save again. Nothing was written.`,
    );
  }
  const path = globalAgentsMdPath(userDataDir);
  mkdirSync(userDataDir, { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(
      temp,
      content.endsWith("\n") || content === "" ? content : `${content}\n`,
      "utf8",
    );
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // best effort
    }
    throw error;
  }
  return path;
}

/**
 * Combined rules section for prompts. Empty when neither file exists, so
 * callers can skip the section entirely.
 */
export function combinedAgentRules(
  userDataDir: string,
  projectRoot: string,
): { project: string; global: string; combined: string } {
  const project = readProjectAgentsMd(projectRoot);
  const global = readGlobalAgentsMd(userDataDir);
  const sections: string[] = [];
  if (project.trim()) {
    sections.push(`PROJECT RULES (AGENTS.md in the project root):\n${project.trim()}`);
  }
  if (global.trim()) {
    sections.push(`GLOBAL RULES (user-level AGENTS.md):\n${global.trim()}`);
  }
  return { project, global, combined: sections.join("\n\n") };
}
