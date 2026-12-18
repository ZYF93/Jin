const BLOCKED_ROOTS = new Set([".git", ".jin", "node_modules", "dist", "dist-electron", "release"]);

/**
 * Normalize a project-relative path and reject anything that could escape the
 * workspace or touch Jin/Git/toolchain internals. Every staging layer and the
 * final writer use this rule, so a generated edit can never become a write the
 * approval-bound coder would refuse.
 *
 * Equivalent spellings collapse to one canonical path (`./a/b`, `a/./b` and
 * `a//b` all become `a/b`), so scope checks compare canonical paths and do not
 * false-reject a file the model addressed with redundant segments. Any `..`
 * segment is rejected outright, even one that would stay inside the project:
 * the model can always retry with the canonical path, and rejecting keeps the
 * rule independent of symlink resolution.
 */
export function normalizeProjectPath(relativePath: string): string {
  const slashed = relativePath.replace(/\\/g, "/");
  if (!slashed || slashed.includes("\0") || slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`Unsafe file path: ${relativePath}`);
  }
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0) {
    throw new Error(`Unsafe file path: ${relativePath}`);
  }
  if (parts.some((part) => part === "..") || BLOCKED_ROOTS.has(parts[0] ?? "")) {
    throw new Error(`Refusing to write Jin/Git/toolchain path: ${relativePath}`);
  }
  return parts.join("/");
}

/** True when a path is safe to use as a project-relative write target. */
export function isProjectPath(relativePath: string): boolean {
  try {
    normalizeProjectPath(relativePath);
    return true;
  } catch {
    return false;
  }
}

export { BLOCKED_ROOTS };
