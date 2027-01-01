import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { augmentToolchainPath } from "./sandbox";

/**
 * Toolchain preflight: a missing compiler must pause the task with an
 * install prompt, not burn the whole implementation step budget on
 * `cargo: not found` retries and then fail with nothing written.
 * Detection uses project markers on disk plus the approved scope's
 * file list, so a brand-new Rust project (Cargo.toml not yet written)
 * is caught before the first model call.
 */

export interface ToolchainRequirement {
  command: string;
  label: string;
  /** Why this toolchain is required (marker file or scope extension). */
  reason: string;
  installHint: string;
}

const INSTALL_HINTS: Record<string, { label: string; hint: string }> = {
  cargo: {
    label: "Rust (Cargo)",
    hint: "install Rust via rustup: https://rustup.rs (then restart Jin or click Continue)",
  },
  rustc: {
    label: "Rust (rustc)",
    hint: "install Rust via rustup: https://rustup.rs",
  },
  go: { label: "Go", hint: "install Go: https://go.dev/dl/" },
  python3: { label: "Python 3", hint: "install Python 3: https://www.python.org/downloads/" },
  python: { label: "Python", hint: "install Python: https://www.python.org/downloads/" },
  node: { label: "Node.js", hint: "install Node.js LTS: https://nodejs.org/" },
  npm: { label: "npm", hint: "install Node.js LTS (includes npm): https://nodejs.org/" },
  pnpm: { label: "pnpm", hint: "install pnpm: https://pnpm.io/installation" },
  yarn: { label: "Yarn", hint: "install Yarn: https://yarnpkg.com/getting-started/install" },
  bun: { label: "Bun", hint: "install Bun: https://bun.sh/" },
  mvn: { label: "Maven", hint: "install Maven: https://maven.apache.org/install.html" },
  gradle: { label: "Gradle", hint: "install Gradle: https://gradle.org/install/" },
  cmake: { label: "CMake", hint: "install CMake: https://cmake.org/download/" },
  ctest: { label: "CMake (ctest)", hint: "install CMake: https://cmake.org/download/" },
  mix: { label: "Elixir (Mix)", hint: "install Elixir: https://elixir-lang.org/install.html" },
  dotnet: {
    label: ".NET SDK",
    hint: "install the .NET SDK: https://dotnet.microsoft.com/download",
  },
  make: { label: "Make", hint: "install Make (build-essential / Xcode Command Line Tools)" },
};

export function toolchainInstallHint(command: string): string | null {
  const base = command
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(?:exe|cmd|bat)$/i, "")
    .toLowerCase();
  const entry = INSTALL_HINTS[base];
  return entry ? `${entry.label} is not installed or not on PATH — ${entry.hint}.` : null;
}

function requirement(command: string, reason: string): ToolchainRequirement {
  const entry = INSTALL_HINTS[command] ?? { label: command, hint: `install ${command}` };
  return { command, label: entry.label, reason, installHint: entry.hint };
}

/** Resolve a bare command on the toolchain-completed PATH. */
export function findOnToolchainPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (command.includes("/") || command.includes("\\")) {
    return existsSync(command) ? command : null;
  }
  const pathValue = augmentToolchainPath(env.PATH ?? env.Path, env.HOME || env.USERPROFILE);
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      const candidate = join(dir, command + ext.toLowerCase());
      try {
        accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        // keep searching
      }
    }
  }
  return null;
}

const MARKER_TOOLCHAINS: Array<{ marker: string; command: string }> = [
  { marker: "Cargo.toml", command: "cargo" },
  { marker: "go.mod", command: "go" },
  { marker: "pyproject.toml", command: "python3" },
  { marker: "pytest.ini", command: "python3" },
  { marker: "setup.py", command: "python3" },
  { marker: "pom.xml", command: "mvn" },
  { marker: "build.gradle", command: "gradle" },
  { marker: "build.gradle.kts", command: "gradle" },
  { marker: "CMakeLists.txt", command: "cmake" },
  { marker: "mix.exs", command: "mix" },
  { marker: "package.json", command: "node" },
];

const EXTENSION_TOOLCHAINS: Record<string, string> = {
  ".rs": "cargo",
  ".go": "go",
  ".py": "python3",
  ".ex": "mix",
  ".exs": "mix",
  ".cs": "dotnet",
  ".fs": "dotnet",
};

/**
 * Toolchains the project (markers on disk) or the approved scope
 * (files about to be written) requires, deduped by command.
 */
export function requiredToolchains(
  root: string,
  candidateFiles: readonly string[] = [],
): ToolchainRequirement[] {
  const byCommand = new Map<string, ToolchainRequirement>();
  const add = (command: string, reason: string) => {
    if (!byCommand.has(command)) byCommand.set(command, requirement(command, reason));
  };
  const dirs = new Set<string>([""]);
  for (const raw of candidateFiles) {
    const file = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    const base = file.split("/").pop() ?? file;
    for (const { marker, command } of MARKER_TOOLCHAINS) {
      if (base === marker) add(command, file);
    }
    const dot = base.lastIndexOf(".");
    if (dot > 0) {
      const command = EXTENSION_TOOLCHAINS[base.slice(dot).toLowerCase()];
      if (command) add(command, file);
    }
    let dir = dirname(file);
    while (dir && dir !== ".") {
      dirs.add(dir);
      const parent = dirname(dir);
      dir = parent === "." ? "" : parent;
    }
  }
  for (const dir of dirs) {
    for (const { marker, command } of MARKER_TOOLCHAINS) {
      if (existsSync(join(root, dir, marker))) {
        add(command, dir ? `${dir}/${marker}` : marker);
      }
    }
    // Package manager from its lockfile (checks run through it).
    const managers: Array<[string, string]> = [
      ["pnpm-lock.yaml", "pnpm"],
      ["yarn.lock", "yarn"],
      ["bun.lockb", "bun"],
      ["bun.lock", "bun"],
      ["package-lock.json", "npm"],
    ];
    for (const [lockfile, command] of managers) {
      if (existsSync(join(root, dir, lockfile))) {
        add(command, dir ? `${dir}/${lockfile}` : lockfile);
      }
    }
  }
  return [...byCommand.values()];
}

export function missingToolchains(
  root: string,
  candidateFiles: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): ToolchainRequirement[] {
  return requiredToolchains(root, candidateFiles).filter(
    (req) => findOnToolchainPath(req.command, env) === null,
  );
}

export function formatMissingToolchains(missing: readonly ToolchainRequirement[]): string {
  return missing
    .map((req) => `- ${req.label} (${req.command}, needed by ${req.reason}): ${req.installHint}`)
    .join("\n");
}
