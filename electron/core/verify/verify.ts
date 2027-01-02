import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ArchOp,
  ArchSnapshot,
  ConformanceResult,
  ImplementationCheck,
} from "../../../shared/ledger/types";
import type { ScanResult } from "../scan/scanner";
import { augmentToolchainPath, buildSandboxEnv, wrapSandboxedCommand } from "../agent/sandbox";
import { commandInvocation, killProcessTree } from "../agent/shell";
import { toolchainInstallHint } from "../agent/toolchain";
import {
  backendAcceptanceChecksForProject,
  runBackendAcceptanceChecks,
  type BackendAcceptanceInput,
} from "./backend-acceptance";
import {
  coverageArgsFor,
  discoverTestFiles,
  normalizeCoverageConfig,
  planTestRun,
  selectionImportGraph,
  validateTestRunConfig,
  type JinVerifyConfig,
} from "./test-run-plan";

export {
  runBackendAcceptanceChecks,
  backendAcceptanceChecksForProject,
  type BackendAcceptanceInput,
} from "./backend-acceptance";
export {
  loadJinVerifyConfig,
  type CoverageVerifyConfig,
  type JinVerifyConfig,
  type TestImpactMode,
} from "./test-run-plan";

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
  jin?: { verify?: JinVerifyConfig };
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
        if (key !== "build" && key !== "scripts" && key !== "testImpact" && key !== "coverage") {
          failConfig(
            `jin.verify.${key} is not a known field (known: build, scripts, testImpact, coverage).`,
          );
        }
      }
      const testRunError = validateTestRunConfig(config, has);
      if (testRunError) failConfig(testRunError);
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

interface CheckExecOutcome {
  error: (Error & { code?: string; killed?: boolean }) | null;
  stdout: string;
  stderr: string;
}

/**
 * Run one check command, killing the whole process tree on abort or
 * timeout and waiting for that kill before settling. execFile's
 * signal/timeout options kill only the direct child: on Windows the
 * child is cmd.exe wrapping npm wrapping node, so an aborted check
 * left node alive holding the project directory (EPERM on cleanup,
 * run 52750651583) and leaking a process per cancelled run.
 */
function execCheck(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    windowsVerbatimArguments?: boolean;
  },
): Promise<CheckExecOutcome> {
  return new Promise((resolveOutcome) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      windowsVerbatimArguments: options.windowsVerbatimArguments,
    });
    const cap = 2 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killReason: "abort" | "timeout" | "maxBuffer" | null = null;
    const finish = (error: CheckExecOutcome["error"]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolveOutcome({ error, stdout, stderr });
    };
    const killAndFinish = (reason: NonNullable<typeof killReason>): void => {
      if (killReason) return;
      killReason = reason;
      void killProcessTree(child).then(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        const error = new Error(
          reason === "timeout"
            ? `Command timed out: ${command} ${args.join(" ")}`
            : reason === "maxBuffer"
              ? `Command output exceeded ${cap} bytes: ${command}`
              : "Project checks cancelled",
        ) as Error & { killed?: boolean };
        error.killed = reason !== "abort";
        // Grandchildren are dead once the tree kill returns; do not
        // wait indefinitely for a wrapper that may never close.
        setTimeout(() => finish(error), 250).unref?.();
        child.once("close", () => finish(error));
      });
    };
    const onAbort = (): void => killAndFinish("abort");
    const timer = setTimeout(() => killAndFinish("timeout"), options.timeoutMs);
    timer.unref?.();
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > cap) killAndFinish("maxBuffer");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > cap) killAndFinish("maxBuffer");
    });
    child.on("error", (error) => {
      if (!killReason) finish(error as Error & { code?: string });
    });
    child.on("close", (code) => {
      if (killReason) return; // killAndFinish settles with its error
      finish(
        code === 0
          ? null
          : Object.assign(new Error(`Command failed: ${command} ${args.join(" ")}`), {
              code: String(code),
            }),
      );
    });
  });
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
  options: { cwd?: string; label?: string; extraArgs?: readonly string[] } = {},
): Promise<ImplementationCheck> {
  const label = options.label ?? script;
  // Extra argv (impacted test files / coverage flags) goes after `--`
  // so every package manager forwards it to the script instead of
  // consuming it as its own flags.
  const baseArgs = options.extraArgs?.length
    ? ["run", script, "--", ...options.extraArgs]
    : ["run", script];
  // bun ships bun.exe; npm/pnpm/yarn are .cmd shims on Windows.
  const baseCommand =
    process.platform === "win32" ? (manager === "bun" ? "bun.exe" : `${manager}.cmd`) : manager;
  // Sandbox mode: same env whitelist + best-effort network/filesystem
  // isolation as agent shell commands, so a test script cannot read
  // provider keys from the environment, phone home, or write outside the
  // workspace where the platform can prevent it. The achieved levels are
  // appended to the check detail, never assumed.
  // .cmd shims (npm.cmd…) cannot be execFile'd directly on Windows
  // (EINVAL); commandInvocation routes them through cmd.exe.
  const invocation = commandInvocation(
    baseCommand,
    baseArgs,
    process.platform,
    process.env.ComSpec,
    { ...process.env, PATH: augmentToolchainPath(process.env.PATH) },
    undefined,
    options.cwd ?? root,
  );
  const wrapped = sandbox
    ? wrapSandboxedCommand(invocation.executable, invocation.args, root)
    : null;
  const command = wrapped?.executable ?? invocation.executable;
  const args = wrapped?.args ?? invocation.args;
  const sandboxNote = wrapped
    ? `\nSandbox: network isolation ${wrapped.networkIsolation}, filesystem isolation ${wrapped.filesystemIsolation}` +
      (wrapped.filesystemIsolation === "none"
        ? " (writes outside the workspace detected, not prevented on this platform)."
        : " (writes outside the workspace blocked read-only).")
    : "";
  return (async (): Promise<ImplementationCheck> => {
    if (signal?.aborted) throw abortError();
    const { error, stdout, stderr } = await execCheck(command, args, {
      cwd: options.cwd ?? root,
      windowsVerbatimArguments:
        invocation.windowsVerbatimArguments && command === invocation.executable,
      timeoutMs,
      signal,
      env: sandbox
        ? buildSandboxEnv(root, process.env, { CI: "1", FORCE_COLOR: "0" })
        : {
            ...process.env,
            PATH: augmentToolchainPath(process.env.PATH),
            CI: "1",
            FORCE_COLOR: "0",
          },
    });
    if (signal?.aborted) throw abortError();
    const output = `${stdout}\n${stderr}`.trim();
    if (error) {
      return {
        name: label,
        status: "fail",
        detail:
          `${error.killed ? "Timed out" : error.message}\n${output.slice(-2000)}${sandboxNote}`.trim(),
      };
    }
    return {
      name: label,
      status: "pass",
      detail: `${output.slice(-2000) || "Passed"}${sandboxNote}`,
    };
  })();
}
function abortError(): Error {
  const error = new Error("Project checks cancelled");
  error.name = "AbortError";
  return error;
}

/* ------------------------------------------------------------------ */
/* Non-JS project checks + no-checks verdict (audit H7).               */
/* runProjectChecks used to recognize only package.json: a Rust/Go/   */
/* Python project got one skip and the pipeline (which blocks only on  */
/* fail) called it verified. Backend toolchains are now detected from */
/* their own markers and run for real; when NOTHING ran, the result   */
/* is an explicit fail the pipeline must block on, unless the caller  */
/* explicitly waives checks (empty/docs project) with a reason.       */
/* ------------------------------------------------------------------ */

export interface BackendCheckCommand {
  name: string;
  /** Marker file that selected this command, project-relative. */
  marker: string;
  /** Project-relative working directory ("" = root). */
  dir: string;
  /** Command sequence; every step must exit 0. */
  steps: Array<{ command: string; args: string[] }>;
}

// Bare names on purpose: commandInvocation resolves them through
// PATH+PATHEXT on Windows. Hardcoding `${name}.exe` skipped .cmd/.bat
// shims entirely, so a fake cargo.cmd in tests was invisible and the
// runner's real cargo.exe cold-compiled the fixture past the test
// timeout (run 53243239929 windows Test).

function backendCommandsInDir(root: string, dir: string): BackendCheckCommand[] {
  const abs = dir ? join(root, dir) : root;
  const has = (name: string): boolean => existsSync(join(abs, name));
  const prefix = dir ? `${dir}: ` : "";
  const marker = (name: string): string => (dir ? `${dir}/${name}` : name);
  const commands: BackendCheckCommand[] = [];
  if (has("Cargo.toml")) {
    commands.push({
      name: `${prefix}cargo test`,
      marker: marker("Cargo.toml"),
      dir,
      steps: [{ command: "cargo", args: ["test"] }],
    });
  }
  if (has("go.mod")) {
    commands.push({
      name: `${prefix}go test`,
      marker: marker("go.mod"),
      dir,
      steps: [
        { command: "go", args: ["vet", "./..."] },
        { command: "go", args: ["test", "./..."] },
      ],
    });
  }
  if (has("pyproject.toml") || has("pytest.ini") || has("tox.ini") || has("setup.py")) {
    const python = process.platform === "win32" ? "python" : "python3";
    commands.push({
      name: `${prefix}pytest`,
      marker: marker(
        has("pyproject.toml")
          ? "pyproject.toml"
          : has("pytest.ini")
            ? "pytest.ini"
            : has("tox.ini")
              ? "tox.ini"
              : "setup.py",
      ),
      dir,
      steps: [{ command: python, args: ["-m", "pytest", "-q"] }],
    });
  }
  if (has("pom.xml")) {
    commands.push({
      name: `${prefix}mvn test`,
      marker: marker("pom.xml"),
      dir,
      steps: [{ command: process.platform === "win32" ? "mvn.cmd" : "mvn", args: ["-q", "test"] }],
    });
  }
  if (has("build.gradle") || has("build.gradle.kts")) {
    const wrapper = has(process.platform === "win32" ? "gradlew.bat" : "gradlew");
    commands.push({
      name: `${prefix}gradle test`,
      marker: marker(has("build.gradle") ? "build.gradle" : "build.gradle.kts"),
      dir,
      steps: [
        {
          command: wrapper
            ? join(abs, process.platform === "win32" ? "gradlew.bat" : "gradlew")
            : process.platform === "win32"
              ? "gradle.bat"
              : "gradle",
          args: ["test"],
        },
      ],
    });
  }
  if (has("CMakeLists.txt")) {
    commands.push({
      name: `${prefix}cmake build+ctest`,
      marker: marker("CMakeLists.txt"),
      dir,
      steps: [
        { command: "cmake", args: ["-S", ".", "-B", "build-jin-verify"] },
        { command: "cmake", args: ["--build", "build-jin-verify"] },
        {
          command: "ctest",
          args: ["--test-dir", "build-jin-verify", "--output-on-failure"],
        },
      ],
    });
  }
  if (has("mix.exs")) {
    commands.push({
      name: `${prefix}mix test`,
      marker: marker("mix.exs"),
      dir,
      steps: [{ command: process.platform === "win32" ? "mix.bat" : "mix", args: ["test"] }],
    });
  }
  try {
    const entries = readdirSync(abs);
    const dotnet = entries.find((name) => /\.(?:sln|csproj|fsproj)$/.test(name));
    if (dotnet) {
      commands.push({
        name: `${prefix}dotnet test`,
        marker: marker(dotnet),
        dir,
        steps: [{ command: "dotnet", args: ["test"] }],
      });
    }
  } catch {
    /* unreadable dir: no commands */
  }
  if (has("Makefile")) {
    try {
      if (/^test\s*:/m.test(readFileSync(join(abs, "Makefile"), "utf8"))) {
        commands.push({
          name: `${prefix}make test`,
          marker: marker("Makefile"),
          dir,
          steps: [{ command: "make", args: ["test"] }],
        });
      }
    } catch {
      /* unreadable Makefile: not a check */
    }
  }
  return commands;
}

/**
 * Detect backend check commands at the root and in directories the
 * changed files live under (polyglot monorepo: services/api/go.mod).
 */
export function detectBackendCheckCommands(
  root: string,
  changedFiles?: readonly string[],
): BackendCheckCommand[] {
  const dirs = new Set<string>([""]);
  for (const raw of changedFiles ?? []) {
    let dir = dirname(raw.replace(/\\/g, "/").replace(/^\.\//, ""));
    while (dir && dir !== ".") {
      dirs.add(dir);
      const parent = dirname(dir);
      dir = parent === "." ? "" : parent;
    }
  }
  const seen = new Set<string>();
  const commands: BackendCheckCommand[] = [];
  for (const dir of [...dirs].sort()) {
    for (const command of backendCommandsInDir(root, dir)) {
      const key = `${command.dir}:${command.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      commands.push(command);
    }
  }
  return commands;
}

function runBackendCommand(
  root: string,
  command: BackendCheckCommand,
  timeoutMs: number,
  signal?: AbortSignal,
  sandbox = false,
): Promise<ImplementationCheck> {
  const cwd = command.dir ? join(root, command.dir) : root;
  const runStep = (step: { command: string; args: string[] }): Promise<string> =>
    new Promise((resolveStep, rejectStep) => {
      if (signal?.aborted) {
        rejectStep(abortError());
        return;
      }
      const invocation = commandInvocation(
        step.command,
        step.args,
        process.platform,
        process.env.ComSpec,
        { ...process.env, PATH: augmentToolchainPath(process.env.PATH) },
        undefined,
        cwd,
      );
      const wrapped = sandbox
        ? wrapSandboxedCommand(invocation.executable, invocation.args, root)
        : null;
      const executable = wrapped?.executable ?? invocation.executable;
      void execCheck(executable, wrapped?.args ?? invocation.args, {
        cwd,
        windowsVerbatimArguments:
          invocation.windowsVerbatimArguments && executable === invocation.executable,
        timeoutMs,
        signal,
        env: sandbox
          ? buildSandboxEnv(root, process.env, { CI: "1", FORCE_COLOR: "0" })
          : {
              ...process.env,
              PATH: augmentToolchainPath(process.env.PATH),
              CI: "1",
              FORCE_COLOR: "0",
            },
      }).then(({ error, stdout, stderr }) => {
        if (signal?.aborted) {
          rejectStep(abortError());
          return;
        }
        const output = `${stdout}\n${stderr}`.trim();
        if (error) {
          const missing = error.code === "ENOENT";
          rejectStep(
            new Error(
              missing
                ? `${step.command} not found on PATH; ${command.marker} project cannot be verified without its toolchain. ${toolchainInstallHint(step.command) ?? ""}`.trim()
                : `${step.command} ${step.args.join(" ")} failed: ${error.message}\n${output.slice(-2000)}`,
            ),
          );
          return;
        }
        resolveStep(output);
      });
    });
  return (async (): Promise<ImplementationCheck> => {
    try {
      const outputs: string[] = [];
      for (const step of command.steps) outputs.push(await runStep(step));
      return {
        name: command.name,
        status: "pass",
        detail: `${command.marker}: ${outputs.join("\n").trim().slice(-2000) || "Passed"}`,
      };
    } catch (error) {
      if (signal?.aborted) throw abortError();
      return {
        name: command.name,
        status: "fail",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  })();
}

/** Machine-readable prefix for the no-checks verdict. */
export const NO_PROJECT_CHECKS_PREFIX = "NO_PROJECT_CHECKS:";

/**
 * The verdict the pipeline must use (H7): verified only when at least
 * one check actually passed and none failed. All-skip is NOT verified.
 */
export function projectChecksVerdict(checks: readonly ImplementationCheck[]): {
  verified: boolean;
  reason: string;
} {
  const failed = checks.filter((check) => check.status === "fail");
  if (failed.length > 0) {
    return {
      verified: false,
      reason: `${failed.length} check(s) failed: ${failed.map((c) => c.name).join(", ")}`,
    };
  }
  const passed = checks.filter((check) => check.status === "pass");
  if (passed.length === 0) {
    return {
      verified: false,
      reason: `${NO_PROJECT_CHECKS_PREFIX} no project check ran (all skipped or none configured); a model summary alone is not verification`,
    };
  }
  return { verified: true, reason: `${passed.length} check(s) passed, none failed` };
}

function noChecksCheck(allowNoChecks: boolean | string | undefined): ImplementationCheck {
  if (allowNoChecks) {
    return {
      name: "project checks",
      status: "skip",
      detail:
        `${NO_PROJECT_CHECKS_PREFIX} no project check ran; explicitly waived by the caller` +
        (typeof allowNoChecks === "string" ? ` (${allowNoChecks})` : "") +
        ". This skip is not verification evidence.",
    };
  }
  return {
    name: "project checks",
    status: "fail",
    detail:
      `${NO_PROJECT_CHECKS_PREFIX} no project check could run: no package.json scripts and no ` +
      "recognized backend toolchain marker (Cargo.toml, go.mod, pyproject.toml/pytest.ini, " +
      "pom.xml, build.gradle, CMakeLists.txt, mix.exs, *.sln/*.csproj, Makefile test target). " +
      "The change is NOT verified; add a test/build command for this project or explicitly " +
      "waive checks (empty/docs project) instead of letting all-skip read as verified.",
  };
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
  options: {
    sandbox?: boolean;
    timeoutMs?: number;
    changedFiles?: readonly string[];
    /**
     * Scan manifest for test-impact selection (imports per file).
     * Without it selection relies on naming convention alone and
     * uncovered changed code forces the full suite.
     */
    scanManifest?: Readonly<Record<string, { imports: readonly string[] }>>;
    /** All known project files (selection graph resolution). */
    knownFiles?: readonly string[];
    /**
     * Explicit waiver for projects with nothing to run (empty/docs):
     * true or a reason string turns the no-checks fail into a named
     * skip. Default false: all-skip must never read as verified (H7).
     * Session wiring: pass this only for established empty/docs
     * projects, never as a blanket default.
     */
    allowNoChecks?: boolean | string;
    /**
     * Backend acceptance gates (contracts/migrations/perf/flaky) to run
     * in addition to .jin/backend-acceptance.json; false disables the
     * config-file gates too.
     */
    backendAcceptance?: BackendAcceptanceInput | false;
  } = {},
): Promise<ImplementationCheck[]> {
  const backendAcceptance = (): ImplementationCheck[] =>
    options.backendAcceptance === false
      ? []
      : [
          ...backendAcceptanceChecksForProject(root),
          ...(options.backendAcceptance
            ? runBackendAcceptanceChecks(options.backendAcceptance)
            : []),
        ];
  const runBackendCommands = async (): Promise<ImplementationCheck[]> => {
    const commands = detectBackendCheckCommands(root, options.changedFiles);
    const results: ImplementationCheck[] = [];
    for (const command of commands) {
      if (signal?.aborted) throw abortError();
      results.push(
        await runBackendCommand(
          root,
          command,
          options.timeoutMs ?? 300_000,
          signal,
          options.sandbox === true,
        ),
      );
    }
    return results;
  };
  const finalize = (checks: ImplementationCheck[]): ImplementationCheck[] => {
    const verdict = projectChecksVerdict(checks);
    if (!verdict.verified && !checks.some((check) => check.status === "fail")) {
      checks.push(noChecksCheck(options.allowNoChecks));
    }
    return checks;
  };
  const packages = affectedPackages(root, options.changedFiles);
  if (packages.length === 0) {
    if (existsSync(join(root, "package.json"))) {
      return finalize([
        {
          name: "project checks",
          status: "fail",
          detail: "package.json is not valid JSON.",
        },
        ...backendAcceptance(),
      ]);
    }
    // Non-JS project: run its own toolchain (cargo/pytest/go/…).
    return finalize([...(await runBackendCommands()), ...backendAcceptance()]);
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
    // Test-impact + coverage planning for this package's test script
    // (batch B items 4/11). Shadow by default: full suite runs and the
    // report states what selection would have run. "selected" is the
    // explicit opt-in that actually shrinks the run; every doubt in
    // planTestRun falls back to full with the reason in the report.
    const verifyConfig = entry.pkg.jin?.verify ?? {};
    const coverageConfig = normalizeCoverageConfig(verifyConfig.coverage);
    const testScript = selected.find((name) => name === "test" || name.startsWith("test:"));
    let testPlanReport: string | null = null;
    let testExtraArgs: string[] = [];
    let runScriptName: string | null = null;
    if (testScript) {
      const packageDir = entry.dir ? join(root, entry.dir) : root;
      const changedInPackage = (options.changedFiles ?? [])
        .map((file) => file.replace(/\\/g, "/").replace(/^\.\//, ""))
        .filter((file) => !entry.dir || file.startsWith(`${entry.dir}/`))
        .map((file) => (entry.dir ? file.slice(entry.dir.length + 1) : file));
      const changedOutsidePackage =
        entry.dir !== "" &&
        (options.changedFiles ?? []).some(
          (file) => !file.replace(/\\/g, "/").startsWith(`${entry.dir}/`),
        );
      const discovery = discoverTestFiles(packageDir);
      const known = new Set<string>([
        ...discovery.testFiles,
        ...changedInPackage,
        ...(options.knownFiles ?? [])
          .map((file) => file.replace(/\\/g, "/"))
          .filter((file) => !entry.dir || file.startsWith(`${entry.dir}/`))
          .map((file) => (entry.dir ? file.slice(entry.dir.length + 1) : file)),
      ]);
      const manifestInPackage = options.scanManifest
        ? Object.fromEntries(
            Object.entries(options.scanManifest)
              .filter(([file]) => !entry.dir || file.startsWith(`${entry.dir}/`))
              .map(([file, value]) => [entry.dir ? file.slice(entry.dir.length + 1) : file, value]),
          )
        : undefined;
      const plan = changedOutsidePackage
        ? {
            execution: "full" as const,
            args: [] as string[],
            selection: null,
            report:
              "Test impact: changes outside this package affect it through workspace " +
              "dependencies; running its full suite.",
          }
        : planTestRun({
            mode:
              verifyConfig.testImpact === "selected" || verifyConfig.testImpact === "off"
                ? verifyConfig.testImpact
                : "shadow",
            scriptBody: entry.pkg.scripts?.[testScript] ?? "",
            changedFiles: options.changedFiles ? changedInPackage : undefined,
            testFiles: discovery.testFiles,
            imports: selectionImportGraph(manifestInPackage, known),
            discoveryTruncated: discovery.truncated,
          });
      // Report only when there is something to report: a known changed
      // scope (shadow/selected verdict) or coverage opt-in. A plain
      // full run with unknown scope gains no extra check row.
      testPlanReport = options.changedFiles?.length || coverageConfig.enabled ? plan.report : null;
      testExtraArgs = [...plan.args];
      runScriptName = testScript;
      if (coverageConfig.enabled) {
        if (coverageConfig.script && coverageConfig.script !== testScript) {
          // A dedicated coverage script replaces the test run (it runs
          // the tests too); impact file args are dropped because the
          // script's argument shape is the project's own.
          runScriptName = coverageConfig.script;
          testExtraArgs = [];
          testPlanReport =
            (testPlanReport ?? plan.report) +
            ` Coverage: running "${coverageConfig.script}" instead of "${testScript}" ` +
            "to produce the coverage artifact (opt-in jin.verify.coverage).";
        } else {
          const coverage = coverageArgsFor(entry.pkg.scripts?.[testScript] ?? "");
          if (coverage) {
            testExtraArgs = [...testExtraArgs, ...coverage.args];
            testPlanReport =
              (testPlanReport ?? plan.report) +
              ` Coverage: ${coverage.runner} coverage flags added so this run produces ` +
              "coverage/lcov.info (opt-in jin.verify.coverage).";
          } else {
            testPlanReport =
              (testPlanReport ?? plan.report) +
              " Coverage: opt-in is on but this test runner cannot emit a parseable " +
              "coverage artifact; set jin.verify.coverage.script to a coverage script.";
          }
        }
      }
    } else if (coverageConfig.enabled) {
      checks.push({
        name: `${prefix}changed-line coverage`,
        status: coverageConfig.mode === "required" ? "fail" : "skip",
        detail:
          "jin.verify.coverage is enabled but this package has no test script to " +
          "produce a coverage artifact.",
      });
    }
    for (const script of selected) {
      if (signal?.aborted) throw abortError();
      const label = `${prefix}${script}`;
      onProgress?.(done, total, label);
      const isTest = script === testScript;
      checks.push(
        await runScript(
          root,
          manager,
          isTest && runScriptName ? runScriptName : script,
          options.timeoutMs ?? 180_000,
          signal,
          options.sandbox === true,
          {
            cwd: entry.dir ? join(root, entry.dir) : root,
            label,
            ...(isTest && testExtraArgs.length ? { extraArgs: testExtraArgs } : {}),
          },
        ),
      );
      if (isTest && testPlanReport) {
        checks.push({
          name: `${prefix}test impact`,
          status: "skip",
          detail: testPlanReport,
        });
      }
      done += 1;
      onProgress?.(done, total, label);
    }
  }
  // Polyglot / JS-with-no-scripts: backend toolchains still run when
  // the change touches backend files, scope is unknown, or no JS check
  // actually executed. A pure-JS change in a repo that also has a
  // Cargo.toml does not pay for cargo test.
  const jsRan = checks.some((check) => check.status === "pass" || check.status === "fail");
  const backendTouched =
    !options.changedFiles ||
    options.changedFiles.some(
      (file) =>
        /\.(?:rs|go|py|java|kt|kts|c|cc|cpp|h|hpp|cs|fs|ex|exs)$/i.test(file) ||
        /(?:^|\/)(?:Cargo\.toml|go\.mod|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?|CMakeLists\.txt|mix\.exs|Makefile)$/.test(
          file,
        ),
    );
  if (!jsRan || backendTouched) {
    checks.push(...(await runBackendCommands()));
  }
  checks.push(...backendAcceptance());
  return finalize(checks);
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
