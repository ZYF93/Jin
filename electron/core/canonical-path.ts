import { realpath, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * One canonical spelling for path comparison and identity.
 *
 * Plain `realpathSync` (the JS implementation) keeps Windows 8.3 short
 * names (`C:\Users\RUNNER~1\…`), while git and the OS report the long
 * form (`C:\Users\runneradmin\…`); comparing the two spellings made a
 * registered worktree look unregistered (run 52750651583) and would let
 * one project open twice under two spellings. `realpathSync.native`
 * asks the OS, which expands short names and symlinks alike.
 *
 * Windows native realpath may return a `\\?\` long-path prefix that git
 * does not recognise as the registered path, so it is stripped — with
 * the UNC form `\\?\UNC\server\share` mapped back to `\\server\share`
 * instead of the broken relative `UNC\server\share`.
 */
export function stripWindowsLongPathPrefix(path: string): string {
  if (/^\\\\\?\\UNC\\/i.test(path)) return `\\\\${path.slice(8)}`;
  return path.replace(/^\\\\\?\\/, "");
}

/** Canonical form of an EXISTING path. Throws like realpathSync. */
export function canonicalExistingPath(path: string): string {
  return stripWindowsLongPathPrefix(realpathSync.native(path));
}

/**
 * Async twin for request-path callers. `fs.promises.realpath` has no
 * `.native`, so the callback form is the only async route to the OS
 * spelling; the promises form keeps 8.3 short names like the sync JS
 * implementation does.
 */
export function canonicalExistingPathAsync(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    realpath.native(path, (error, resolved) => {
      if (error) reject(error);
      else resolvePromise(stripWindowsLongPathPrefix(resolved));
    });
  });
}

/**
 * Canonical form of a path whose leaf may not exist yet: resolve the
 * deepest existing ancestor natively and re-append the missing suffix,
 * so a not-yet-created path under a symlinked or 8.3-spelled root still
 * compares equal to the same path spelled canonically. Never throws;
 * a path with no existing ancestor falls back to its lexical resolve.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(canonicalExistingPath(current), ...suffix);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

/** True when both spellings name the same path (case-insensitive on Windows). */
export function sameCanonicalPath(a: string, b: string): boolean {
  const left = canonicalPath(a);
  const right = canonicalPath(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * True when `child` is `parent` itself or lives under it, comparing
 * canonical spellings on both sides. `path.relative` is already
 * case-insensitive on Windows; the canonicalisation is what makes an
 * 8.3-spelled child match a long-form parent (and vice versa).
 */
export function isPathInside(parent: string, child: string): boolean {
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}
