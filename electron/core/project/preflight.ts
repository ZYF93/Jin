import { accessSync, constants, existsSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Path-shape preflight for project open (dead-end audit batch 2, item 7).
 *
 * `.jin` as a file, `config.yaml`/`wal.jsonl` as directories, or a read-only
 * project directory used to surface as bare EEXIST/EISDIR/EACCES from deep
 * inside init/session construction, with no hint which path was wrong or how
 * to fix it. Every check here names the path, the expected shape, what was
 * found, and the remedy. Nothing is moved or deleted: shape anomalies are
 * the user's files to fix.
 */

function shapeOf(path: string): string {
  const stat = statSync(path);
  if (stat.isDirectory()) return "a directory";
  if (stat.isFile()) return "a file";
  if (stat.isSymbolicLink()) return "a symbolic link";
  return "a special file";
}

function expectDirectory(path: string, what: string): void {
  if (!existsSync(path)) {
    // existsSync is false for a broken symlink too; that shape would fail
    // later as a bare EEXIST from mkdir, so name it here.
    try {
      if (lstatSync(path).isSymbolicLink()) {
        throw new Error(
          `Jin cannot open this project: ${path} (${what}) is a broken symbolic link. ` +
            `Fix the link target or move the link aside, then reopen the project.`,
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("broken symbolic link")) throw error;
      // Genuinely missing: init heals it.
    }
    return;
  }
  if (!statSync(path).isDirectory()) {
    throw new Error(
      `Jin cannot open this project: ${path} (${what}) must be a directory but is ${shapeOf(path)}. ` +
        `Move or rename it aside (Jin will not delete it), then reopen the project.`,
    );
  }
}

function expectFile(path: string, what: string): void {
  if (!existsSync(path)) return;
  if (!statSync(path).isFile()) {
    throw new Error(
      `Jin cannot open this project: ${path} (${what}) must be a file but is ${shapeOf(path)}. ` +
        `Move or rename it aside (Jin will not delete it), then reopen the project.`,
    );
  }
}

function expectWritable(path: string, what: string): void {
  if (!existsSync(path)) return;
  try {
    accessSync(path, constants.W_OK);
  } catch {
    throw new Error(
      `Jin cannot open this project: ${path} (${what}) is not writable. ` +
        `Fix the file permissions (or copy the project somewhere writable), then reopen the project.`,
    );
  }
}

/**
 * Validate the `.jin/` scaffold shapes and writability before init or the
 * session constructor touches anything. Missing paths are fine (init heals
 * them); wrong shapes and read-only paths fail here with an actionable
 * message instead of a bare errno later.
 */
export function preflightProjectPaths(root: string): void {
  const jin = join(root, ".jin");
  const cache = join(jin, "cache");
  const config = join(jin, "config.yaml");
  const wal = join(jin, "wal.jsonl");
  expectDirectory(root, "project root");
  // Root writability only matters when .jin still has to be created there;
  // an existing writable .jin inside a read-only root stays openable.
  if (!existsSync(jin)) expectWritable(root, "project root");
  expectDirectory(jin, "Jin project directory");
  expectWritable(jin, "Jin project directory");
  expectDirectory(cache, "Jin cache directory");
  expectWritable(cache, "Jin cache directory");
  expectFile(config, "Jin config");
  expectWritable(config, "Jin config");
  expectFile(wal, "Jin WAL ledger");
  expectWritable(wal, "Jin WAL ledger");
  expectFile(join(jin, "mcp.json"), "project MCP config");
  expectFile(join(jin, "constraints.json"), "Jin constraints");
  expectFile(join(cache, "index.db"), "Jin index cache");
}
