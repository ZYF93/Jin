import { execFile, execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ArchOp,
  ArchSnapshot,
  ConformanceResult,
  ImplementationCheck,
} from "../../../shared/ledger/types";
import type { ScanResult } from "../scan/scanner";
import { buildSandboxEnv, wrapSandboxedCommand } from "../agent/sandbox";

export interface VerifyInput {
  root: string;
  snapshot: ArchSnapshot;
  scan: ScanResult;
  ops: readonly ArchOp[];
  opRecordIds: readonly string[];
}

function observedLevelNodes(scan: ScanResult): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of scan.nodes) {
    if (node.level !== "L0" && node.level !== "L1") continue;
    map.set(node.id, node.file || node.path);
  }
  return map;
}

/**
 * Check that the approved structural target is actually present in a fresh
 * scan. Structural edges are accepted as declared metadata; node existence and
 * file/symbol presence are checked against source facts.
 */
export function verifyArchitecture(input: VerifyInput): {
  results: ConformanceResult[];
  check: ImplementationCheck;
} {
  const observed = observedLevelNodes(input.scan);
  const observedFiles = new Map(
    input.scan.nodes.filter((node) => node.file).map((node) => [node.file, node]),
  );
  const results: ConformanceResult[] = [];
  const pushOp = (result: Omit<ConformanceResult, "kind">): void => {
    results.push({ ...result, kind: "op" });
  };

  input.ops.forEach((op, index) => {
    const opId = input.opRecordIds[index] ?? `${input.snapshot.lastRecordId ?? "version"}:${index}`;
    if (op.op === "node.add") {
      const node = op.node;
      if (node.level === "facet" || node.kind === "external") {
        const fileNode = observedFiles.get(node.file);
        pushOp({
          opId,
          status: fileNode ? "pass" : "fail",
          evidence: fileNode
            ? [`Observed source file ${node.file}`]
            : [`Source file ${node.file || "(none)"} was not observed`],
        });
        return;
      }
      const where = observed.get(node.id);
      pushOp({
        opId,
        status: where ? "pass" : "fail",
        evidence: where
          ? [`Observed ${node.level} ${node.name} at ${where || node.path}`]
          : [
              `Not observed in a fresh scan: ${node.level} ${node.name} (${node.path || node.file || "no path"})`,
            ],
      });
      return;
    }
    if (op.op === "node.update") {
      const node = input.snapshot.nodes[op.id];
      const where = observed.get(op.id);
      pushOp({
        opId,
        status: where || (node?.level === "facet" && node.file) ? "pass" : "fail",
        evidence: where
          ? [`Observed updated node ${node?.name ?? op.id} at ${where}`]
          : node?.level === "facet" && node.file
            ? [`Facet ${node.name} mapped to observed file ${node.file}`]
            : [`Updated node ${op.id} was not observed`],
      });
      return;
    }
    if (op.op === "node.remove") {
      const node = input.snapshot.nodes[op.id];
      const stillObserved =
        observed.has(op.id) || Boolean(node?.file && observedFiles.has(node.file));
      pushOp({
        opId,
        status: stillObserved ? "fail" : "pass",
        evidence: stillObserved
          ? [`Removed node ${node?.name ?? op.id} is still present in source facts`]
          : [`Removed node ${node?.name ?? op.id} is no longer observed`],
      });
      return;
    }
    pushOp({
      opId,
      status: "pass",
      evidence: [`Structural ${op.op} is declared in the approved snapshot`],
    });
  });

  // Drift: compare L0/L1 scan facts with the approved snapshot, ignoring
  // external packages and facets (facets are finer than the approval surface).
  const declared = new Set(
    Object.values(input.snapshot.nodes)
      .filter(
        (node) =>
          (node.level === "L0" || node.level === "L1") &&
          node.kind !== "external" &&
          node.kind !== "system" &&
          (node.metadata.scanned === true ||
            node.metadata.origin === "scan" ||
            node.level === "L1"),
      )
      .map((node) => node.id),
  );
  const observedIds = new Set(
    input.scan.nodes
      .filter(
        (node) =>
          (node.level === "L0" || node.level === "L1") &&
          node.kind !== "external" &&
          node.kind !== "system",
      )
      .map((node) => node.id),
  );
  const undeclared = [...observedIds].filter((id) => !input.snapshot.nodes[id]);
  const missing = [...declared].filter((id) => !observedIds.has(id));
  const driftPass = undeclared.length === 0 && missing.length === 0;
  results.push({
    opId: input.opRecordIds[0] ?? "drift",
    kind: "drift",
    status: driftPass ? "pass" : "fail",
    evidence: driftPass
      ? ["No architecture drift detected between approved L0/L1 nodes and source scan"]
      : [
          ...undeclared.slice(0, 8).map((id) => `Undeclared source node ${id}`),
          ...missing.slice(0, 8).map((id) => `Declared node ${id} has no source fact`),
        ],
  });

  const failed = results.filter((result) => result.status === "fail").length;
  return {
    results,
    check: {
      name: "architecture conformance",
      status: failed === 0 ? "pass" : "fail",
      detail:
        failed === 0
          ? `${results.length} conformance checks passed`
          : `${failed} of ${results.length} conformance checks failed`,
    },
  };
}

export interface VerifyPackageJson {
  name?: string;
  scripts?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  version?: string;
  /**
   * Explicit verify configuration, e.g.
   * `"jin": { "verify": { "build": "build:web" } }` to pick a build variant,
   * `"build": false` to waive the build gate explicitly (reported as a skip,
   * never silent), or `"scripts": ["typecheck", "build"]` to pin the list.
   */
  jin?: { verify?: { build?: string | false; scripts?: string[] } };
}

type PackageJson = VerifyPackageJson;

/**
 * Build-script probe order. A build is a mandatory gate whenever the project
 * defines one: typecheck/test/lint passing does not prove the app bundles
 * (a missing export once shipped exactly that way). `build:app` wins over
 * `build` because in Electron-style repos `build` often adds packaging
 * (electron-builder) on top of the real compile/bundle step; the compile
 * gate is what verification needs. Frontend variants follow, then the
 * generic `compile`.
 */
export const BUILD_SCRIPT_VARIANTS = [
  "build:app",
  "build",
  "build:web",
  "build:client",
  "build:renderer",
  "build:frontend",
  "compile",
] as const;

export interface SelectedVerifyScripts {
  /** Scripts to run, in order. */
  selected: string[];
  /** Explicit skips (build waived by config, typecheck covered by build). */
  skipped: ImplementationCheck[];
  /** Config named a build script that does not exist: a hard failure. */
  configError?: string;
}

/** Does this script body already type-check (so a separate typecheck is a duplicate)? */
function scriptCoversTypecheck(body: string): boolean {
  // Command position only: `echo tsc`, `tsc --version` or a quoted
  // mention must not retire the real typecheck gate.
  for (const segment of body.split(/&&|\|\||[;|]/)) {
    const command = segment.trim().replace(/^(?:npx|bunx|pnpm\s+exec|yarn\s+exec)\s+/, "");
    if (
      /^(?:\.\/node_modules\/\.bin\/|node_modules\/\.bin\/)?(?:tsc|vue-tsc|svelte-check)(?:\s|$)/.test(
        command,
      )
    ) {
      if (!/\s--(?:version|help|init)\b/.test(command)) return true;
    }
    if (
      /^(?:pnpm|npm|yarn|bun)(?:\s+run)?\s+(?:typecheck|type-check|check-types)(?:\s|$)/.test(
        command,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function selectVerifyScripts(pkg: VerifyPackageJson): SelectedVerifyScripts {
  const scripts = pkg.scripts ?? {};
  const has = (name: string): boolean =>
    typeof scripts[name] === "string" && scripts[name]!.trim() !== "";
  const config = pkg.jin?.verify;
  const skipped: ImplementationCheck[] = [];
  let configError: string | undefined;
  const failConfig = (message: string): void => {
    configError = configError ? `${configError} ${message}` : message;
  };
  if (config !== undefined) {
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
      failConfig("jin.verify must be an object.");
    } else {
      for (const key of Object.keys(config)) {
        if (key !== "build" && key !== "scripts") {
          failConfig(`jin.verify.${key} is not a known field (known: build, scripts).`);
        }
      }
      if (
        config.build !== undefined &&
        config.build !== false &&
        typeof config.build !== "string"
      ) {
        failConfig("jin.verify.build must be a script name or false.");
      }
      if (config.scripts !== undefined && !Array.isArray(config.scripts)) {
        failConfig("jin.verify.scripts must be an array of script names.");
      }
    }
  }

  let build: string | null = null;
  if (config?.build === false) {
    skipped.push({
      name: "build",
      status: "skip",
      detail:
        "Build gate explicitly waived by jin.verify.build=false in package.json; " +
        "no build evidence was produced for this change.",
    });
  } else if (typeof config?.build === "string" && config.build.trim()) {
    if (has(config.build)) build = config.build;
    else
      failConfig(
        `jin.verify.build names script "${config.build}" but package.json has no such script. ` +
          `Fix the config or add the script; the build gate cannot run.`,
      );
  } else if (typeof config?.build === "string") {
    failConfig("jin.verify.build must be a non-empty script name or false.");
  } else {
    build = BUILD_SCRIPT_VARIANTS.find(has) ?? null;
  }

  let selected: string[];
  if (Array.isArray(config?.scripts)) {
    if (config.scripts.length === 0) {
      failConfig("jin.verify.scripts is empty; name the scripts to run or remove the field.");
    }
    selected = [];
    for (const name of config.scripts) {
      if (typeof name !== "string" || !name.trim()) {
        failConfig("jin.verify.scripts entries must be non-empty script names.");
      } else if (!has(name)) {
        // A typo'd explicit script was silently dropped and the run
        // passed without it; that is a config error, not a skip.
        failConfig(
          `jin.verify.scripts names script "${name}" but package.json has no such script.`,
        );
      } else if (selected.includes(name)) {
        failConfig(`jin.verify.scripts lists script "${name}" twice.`);
      } else {
        selected.push(name);
      }
    }
    // An explicit list does not silently drop the build gate.
    if (build && !selected.includes(build)) selected.push(build);
  } else {
    // Canonical names first; common variants only when the canonical
    // script is absent, so a project whose only gate is `type-check`
    // or `test:unit` is not reported as having no checks at all.
    const pick = (names: readonly string[]): string | null => names.find(has) ?? null;
    selected = [
      pick(["typecheck", "type-check", "check-types"]),
      pick(["lint", "lint:check", "check:lint"]),
      pick(["test", "test:unit", "test:ci"]),
    ].filter((name): name is string => name !== null);
    if (build) selected.push(build);
  }

  // Build must run; a standalone typecheck the build already performs is a
  // duplicate, so it becomes an explicit skip naming the covering script.
  const typecheckScript = selected.find((name) =>
    ["typecheck", "type-check", "check-types"].includes(name),
  );
  if (build && typecheckScript && scriptCoversTypecheck(scripts[build] ?? "")) {
    selected = selected.filter((name) => name !== typecheckScript);
    skipped.push({
      name: typecheckScript,
      status: "skip",
      detail: `Covered by the "${build}" script, which already type-checks; not run twice.`,
    });
  }
  return { selected, skipped, ...(configError ? { configError } : {}) };
}

function readPackageJson(dir: string): PackageJson | null {
  const path = join(dir, "package.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
  } catch {
    return null;
  }
}

/** Workspace glob patterns from package.json `workspaces` + pnpm-workspace.yaml. */
function workspacePatterns(root: string, rootPkg: PackageJson | null): string[] {
  const patterns: string[] = [];
  const workspaces = rootPkg?.workspaces;
  if (Array.isArray(workspaces)) patterns.push(...workspaces);
  else if (workspaces?.packages) patterns.push(...workspaces.packages);
  const pnpmWorkspace = join(root, "pnpm-workspace.yaml");
  if (existsSync(pnpmWorkspace)) {
    let inPackages = false;
    for (const line of readFileSync(pnpmWorkspace, "utf8").split("\n")) {
      const inline = line.match(/^packages\s*:\s*\[(.*)\]\s*$/);
      if (inline?.[1]) {
        for (const item of inline[1].split(",")) {
          const value = item.trim().replace(/^['"]|['"]$/g, "");
          if (value) patterns.push(value);
        }
        continue;
      }
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
        continue;
      }
      if (inPackages) {
        const item = line.match(/^\s+-\s*['"]?([^'"#]+?)['"]?\s*$/);
        if (item?.[1]) patterns.push(item[1].trim());
        else if (/^\S/.test(line)) inPackages = false;
      }
    }
  }
  return [...new Set(patterns.filter(Boolean))];
}

/** Expand one workspace pattern (`packages/*`, `apps/web`, `libs/**`) to dirs. */
function expandWorkspacePattern(root: string, pattern: string): string[] {
  const segments = pattern.replace(/\\/g, "/").split("/").filter(Boolean);
  let dirs = [""];
  const childDirs = (dir: string): string[] => {
    try {
      return readdirSync(join(root, dir), { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith("."),
        )
        .map((entry) => (dir ? `${dir}/${entry.name}` : entry.name));
    } catch {
      return [];
    }
  };
  for (const segment of segments) {
    const next: string[] = [];
    for (const dir of dirs) {
      if (segment === "*") {
        next.push(...childDirs(dir));
      } else if (segment === "**") {
        // Zero or more levels: the dir itself plus every descendant
        // (depth-capped), not just one level down.
        next.push(dir);
        let frontier = childDirs(dir);
        for (let depth = 0; depth < 6 && frontier.length > 0; depth += 1) {
          next.push(...frontier);
          frontier = frontier.flatMap(childDirs);
        }
      } else if (segment.includes("*")) {
        const regex = new RegExp(
          `^${segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
        );
        for (const child of childDirs(dir)) {
          const name = child.split("/").pop() ?? child;
          if (regex.test(name)) next.push(child);
        }
      } else {
        next.push(dir ? `${dir}/${segment}` : segment);
      }
    }
    dirs = [...new Set(next)];
  }
  return dirs.filter((dir) => dir && existsSync(join(root, dir, "package.json")));
}

export interface AffectedPackage {
  /** Project-relative package directory; "" is the root package. */
  dir: string;
  pkg: PackageJson;
}

/** All workspace packages (excluding root), keyed by relative dir. */
export function discoverWorkspacePackages(root: string): AffectedPackage[] {
  const rootPkg = readPackageJson(root);
  const dirs = new Set<string>();
  const excluded = new Set<string>();
  for (const pattern of workspacePatterns(root, rootPkg)) {
    if (pattern.startsWith("!")) {
      for (const dir of expandWorkspacePattern(root, pattern.slice(1))) excluded.add(dir);
    } else {
      for (const dir of expandWorkspacePattern(root, pattern)) dirs.add(dir);
    }
  }
  for (const dir of excluded) dirs.delete(dir);
  const packages: AffectedPackage[] = [];
  for (const dir of [...dirs].sort()) {
    // Keep unparseable package.json entries (pkg {}) so the check stage
    // can fail them by name instead of silently verifying the parent.
    packages.push({ dir, pkg: readPackageJson(join(root, dir)) ?? {} });
  }
  return packages;
}

const ROOT_CONFIG_FILE =
  /^(package\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml|yarn\.lock|package-lock\.json|bun\.lockb?|tsconfig[^/]*\.json|vite\.config\.[^/]+|webpack\.config\.[^/]+|rollup\.config\.[^/]+|babel\.config\.[^/]+|\.babelrc[^/]*)$/;

/**
 * Which packages a change must verify. Each changed file belongs to its
 * nearest enclosing package.json; workspace packages that (transitively)
 * depend on an affected package are affected too, because their build/test
 * consumes the changed code. A root config/lockfile change affects every
 * workspace package. With no changed-file list (unknown scope) only the
 * root package runs, preserving the legacy behavior.
 */
export function affectedPackages(
  root: string,
  changedFiles?: readonly string[],
): AffectedPackage[] {
  const rootPkg = readPackageJson(root);
  const workspace = discoverWorkspacePackages(root);
  const byDir = new Map<string, AffectedPackage>();
  if (rootPkg) byDir.set("", { dir: "", pkg: rootPkg });
  for (const entry of workspace) byDir.set(entry.dir, entry);

  if (!changedFiles || changedFiles.length === 0) {
    return rootPkg ? [{ dir: "", pkg: rootPkg }] : [];
  }

  const affected = new Set<string>();
  let rootConfigChanged = false;
  for (const raw of changedFiles) {
    const file = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!file.includes("/") && ROOT_CONFIG_FILE.test(file)) rootConfigChanged = true;
    // Nearest enclosing package.json, walking up to (and including) root.
    let dir = dirname(file);
    if (dir === ".") dir = "";
    for (;;) {
      if (byDir.has(dir) || existsSync(join(root, dir, "package.json"))) {
        if (!byDir.has(dir)) {
          const pkg = readPackageJson(join(root, dir));
          if (pkg) byDir.set(dir, { dir, pkg });
        }
        if (byDir.has(dir)) affected.add(dir);
        break;
      }
      if (!dir) break;
      const parent = dirname(dir);
      dir = parent === "." ? "" : parent;
    }
  }
  if (rootConfigChanged) {
    for (const entry of workspace) affected.add(entry.dir);
    if (rootPkg) affected.add("");
  }
  // Reverse workspace dependencies, transitively.
  let grew = true;
  while (grew) {
    grew = false;
    const affectedNames = new Set(
      [...affected].map((dir) => byDir.get(dir)?.pkg.name).filter(Boolean),
    );
    // The root package can depend on a workspace package too (root app
    // consuming packages/ui); excluding it skipped the root checks.
    const dependents = rootPkg ? [{ dir: "", pkg: rootPkg }, ...workspace] : workspace;
    for (const entry of dependents) {
      if (affected.has(entry.dir)) continue;
      const deps = {
        ...entry.pkg.dependencies,
        ...entry.pkg.devDependencies,
        ...entry.pkg.peerDependencies,
        ...entry.pkg.optionalDependencies,
      };
      if (Object.keys(deps).some((name) => affectedNames.has(name))) {
        affected.add(entry.dir);
        grew = true;
      }
    }
  }
  if (affected.size === 0 && rootPkg) affected.add("");
  return [...affected]
    .sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)))
    .map((dir) => byDir.get(dir))
    .filter((entry): entry is AffectedPackage => Boolean(entry));
}

function packageManager(root: string): string {
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(root, "yarn.lock"))) return "yarn";
  if (existsSync(join(root, "bun.lockb")) || existsSync(join(root, "bun.lock"))) return "bun";
  return "npm";
}

function runScript(
  root: string,
  manager: string,
  script: string,
  timeoutMs = 180_000,
  signal?: AbortSignal,
  sandbox = false,
  options: { cwd?: string; label?: string } = {},
): Promise<ImplementationCheck> {
  const label = options.label ?? script;
  const baseArgs = ["run", script];
  const baseCommand = process.platform === "win32" ? `${manager}.cmd` : manager;
  // Sandbox mode: same env whitelist + best-effort network/filesystem
  // isolation as agent shell commands, so a test script cannot read
  // provider keys from the environment, phone home, or write outside the
  // workspace where the platform can prevent it. The achieved levels are
  // appended to the check detail, never assumed.
  const wrapped = sandbox ? wrapSandboxedCommand(baseCommand, baseArgs, root) : null;
  const command = wrapped?.executable ?? baseCommand;
  const args = wrapped?.args ?? baseArgs;
  const sandboxNote = wrapped
    ? `\nSandbox: network isolation ${wrapped.networkIsolation}, filesystem isolation ${wrapped.filesystemIsolation}` +
      (wrapped.filesystemIsolation === "none"
        ? " (writes outside the workspace detected, not prevented on this platform)."
        : " (writes outside the workspace blocked read-only).")
    : "";
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const child = execFile(
      command,
      args,
      {
        cwd: options.cwd ?? root,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        // Stop kills the check process instead of letting it run to the
        // 180s timeout and then writing results for a cancelled run.
        signal,
        env: sandbox
          ? buildSandboxEnv(root, process.env, { CI: "1", FORCE_COLOR: "0" })
          : {
              ...process.env,
              CI: "1",
              FORCE_COLOR: "0",
            },
      },
      (error, stdout, stderr) => {
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        const output = `${stdout}\n${stderr}`.trim();
        if (error) {
          const timeout = (error as NodeJS.ErrnoException & { killed?: boolean }).killed;
          resolve({
            name: label,
            status: "fail",
            detail:
              `${timeout ? "Timed out" : error.message}\n${output.slice(-2000)}${sandboxNote}`.trim(),
          });
          return;
        }
        resolve({
          name: label,
          status: "pass",
          detail: `${output.slice(-2000) || "Passed"}${sandboxNote}`,
        });
      },
    );
    child.on("error", (error) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      resolve({ name: label, status: "fail", detail: error.message });
    });
  });
}

function abortError(): Error {
  const error = new Error("Project checks cancelled");
  error.name = "AbortError";
  return error;
}

/**
 * Run the project's own typecheck/lint/test/build scripts; never invent
 * commands. The build gate is mandatory whenever a build variant exists
 * (see BUILD_SCRIPT_VARIANTS / jin.verify config). With `changedFiles`, a
 * monorepo verifies each affected package (nearest package.json per file,
 * plus workspace dependents) instead of only the root; without it, only
 * the root package runs. With `signal`, cancellation kills the running
 * script and rejects with an AbortError so callers never record check
 * results (or a WAL implementation record) for a run the user stopped.
 */
export async function runProjectChecks(
  root: string,
  signal?: AbortSignal,
  onProgress?: (current: number, total: number, script: string) => void,
  options: { sandbox?: boolean; timeoutMs?: number; changedFiles?: readonly string[] } = {},
): Promise<ImplementationCheck[]> {
  const packages = affectedPackages(root, options.changedFiles);
  if (packages.length === 0) {
    // Distinguish "no package.json anywhere relevant" (skip) from a root
    // package.json that exists but does not parse (fail).
    if (existsSync(join(root, "package.json"))) {
      return [
        {
          name: "project checks",
          status: "fail",
          detail: "package.json is not valid JSON.",
        },
      ];
    }
    return [
      {
        name: "project checks",
        status: "skip",
        detail: "No package.json found; no project typecheck/lint/test/build scripts to run.",
      },
    ];
  }
  const manager = packageManager(root);
  const plan = packages.map((entry) => ({ entry, ...selectVerifyScripts(entry.pkg) }));
  const total = plan.reduce((sum, item) => sum + item.selected.length, 0);
  const checks: ImplementationCheck[] = [];
  let done = 0;
  for (const { entry, selected, skipped, configError } of plan) {
    const prefix = entry.dir ? `${entry.dir}: ` : "";
    const entryPackageJson = join(root, entry.dir, "package.json");
    if (existsSync(entryPackageJson) && readPackageJson(join(root, entry.dir)) === null) {
      checks.push({
        name: `${prefix}project checks`,
        status: "fail",
        detail: `${entry.dir ? `${entry.dir}/` : ""}package.json is not valid JSON; its scripts cannot run.`,
      });
      continue;
    }
    if (configError) {
      checks.push({ name: `${prefix}build`, status: "fail", detail: configError });
    }
    for (const skip of skipped) {
      checks.push({ ...skip, name: `${prefix}${skip.name}` });
    }
    if (selected.length === 0 && !configError) {
      checks.push({
        name: entry.dir ? `${entry.dir}: project checks` : "project checks",
        status: "skip",
        detail: `No typecheck/lint/test/build scripts found in ${entry.dir ? `${entry.dir}/` : ""}package.json.`,
      });
      continue;
    }
    for (const script of selected) {
      if (signal?.aborted) throw abortError();
      const label = `${prefix}${script}`;
      onProgress?.(done, total, label);
      checks.push(
        await runScript(
          root,
          manager,
          script,
          options.timeoutMs ?? 180_000,
          signal,
          options.sandbox === true,
          {
            cwd: entry.dir ? join(root, entry.dir) : root,
            label,
          },
        ),
      );
      done += 1;
      onProgress?.(done, total, label);
    }
  }
  return checks;
}

export async function runScriptCheck(
  root: string,
  manager: string,
  script: string,
  timeoutMs = 180_000,
  signal?: AbortSignal,
  sandbox = false,
): Promise<ImplementationCheck> {
  return runScript(root, manager, script, timeoutMs, signal, sandbox);
}

export function packageManagerFor(root: string): string {
  return packageManager(root);
}

export function gitState(root: string): { commit: string; files: string[] } {
  try {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files = status
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean)
      .map((line) => line.split(" -> ").pop() ?? line);
    return { commit: commit || "working-tree", files };
  } catch {
    return { commit: "working-tree", files: [] };
  }
}
