/**
 * Drag-and-drop project opening policy (audit M12). Dropping a folder
 * anywhere opens it as a project, but:
 *
 * - a dropped *file* is never claimed as a project path (the composer
 *   owns file drops; anything else is ignored, not opened);
 * - dropping the already-open project is a no-op;
 * - switching projects while work is running (busy / agent working /
 *   scanning) requires explicit confirmation first — an accidental
 *   drop must not yank the window away from a running task.
 *
 * Pure so the policy is unit-testable; App.tsx supplies the DOM facts
 * (webkitGetAsEntry directory check, store state) and the confirm UI.
 */
export type ProjectDropDecision = "ignore" | "open" | "confirm";

export interface ProjectDropFacts {
  /** Path from webUtils.getPathForFile; empty when unavailable. */
  path: string;
  /**
   * Directory verdict from DataTransferItem.webkitGetAsEntry():
   * true = directory, false = regular file, null = entry API gave no
   * verdict (fall back to claiming the path, as before).
   */
  isDirectoryEntry: boolean | null;
  /** MIME type of the dropped file; images belong to the composer. */
  mimeType: string;
  /** Root of the project currently open in this window, if any. */
  currentRoot: string | null;
  /** True while a task is running in this window. */
  running: boolean;
}

function normalizeRoot(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function decideProjectDrop(facts: ProjectDropFacts): ProjectDropDecision {
  if (!facts.path) return "ignore";
  if (facts.mimeType.startsWith("image/")) return "ignore";
  if (facts.isDirectoryEntry === false) return "ignore";
  if (facts.currentRoot && normalizeRoot(facts.currentRoot) === normalizeRoot(facts.path)) {
    return "ignore";
  }
  if (facts.currentRoot && facts.running) return "confirm";
  return "open";
}

/** Confirmation copy for a drop that would interrupt running work. */
export function projectDropConfirmText(path: string, language: "zh" | "en"): string {
  return language === "zh"
    ? `当前项目有任务正在运行。切换到拖入的项目会离开当前窗口的任务视图。\n\n打开 ${path}？`
    : `A task is running in the current project. Switching leaves its view in this window.\n\nOpen ${path}?`;
}
