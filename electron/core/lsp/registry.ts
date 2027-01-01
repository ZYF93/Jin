import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LspStatus } from "../../../shared/ipc";
import { findOnToolchainPath } from "../agent/toolchain";

/**
 * Locate a Node module inside Jin's packaged app. In development, `node_modules`
 * lives at the project root. In a packaged Electron app, it is under the asar
 * archive; the bundled `typescript-language-server` entry is unpacked into
 * `process.resourcesPath` (see `electron-builder.json5` → `asarUnpack`).
 */
function locateNodeModuleModule(module: "typescript-language-server"): string | null {
  const candidates: string[] = [];
  // Packaged app: resourcesPath/node_modules/typescript-language-server.
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resources) candidates.push(join(resources, "node_modules", module));
  // Development: walk up from this file's location to find node_modules. The
  // main process bundle is ESM, so resolve the directory from import.meta.url
  // (a bare `__dirname` would be undefined in an ESM module).
  const here = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
  candidates.push(join(here, "node_modules", module));
  for (const candidate of candidates) {
    const pkg = join(candidate, "package.json");
    if (existsSync(pkg)) return candidate;
  }
  return null;
}

/**
 * Detect the bundled `typescript-language-server` entry point. Returns a
 * spec whose `commands[0]` is the Node binary and `entryPath` is the CLI.
 * `null` when the bundled copy is absent (e.g. a stripped-down install).
 */
function bundledTypeScriptSpec(): LanguageServerSpec | null {
  const moduleDir = locateNodeModuleModule("typescript-language-server");
  if (!moduleDir) return null;
  const cli = join(moduleDir, "lib", "cli.mjs");
  if (!existsSync(cli)) return null;
  const nodeBinary = process.execPath;
  return {
    id: "typescript-bundled",
    language: "TypeScript / React (bundled)",
    extensions: [".ts", ".tsx", ".js", ".jsx"],
    commands: [nodeBinary],
    args: [cli],
    // In the packaged app process.execPath is the Electron binary, not
    // Node: without ELECTRON_RUN_AS_NODE it would launch a second Jin
    // window instead of running the language server script.
    ...(process.versions.electron ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
    installHint: "Bundled with Jin — no install required.",
    source: "bundled",
    entryPath: cli,
    commandLabel: `${nodeBinary} ${cli}`,
  };
}

export interface LanguageServerSpec {
  id: string;
  language: string;
  extensions: string[];
  commands: string[];
  installHint: string;
  /** `path` means a system-installed server; `marketplace` means a VSIX download. */
  source?: "path" | "marketplace" | "bundled";
  extensionId?: string;
  version?: string;
  installedAt?: string;
  displayName?: string;
  /** Explicit argv. For Node entrypoints the script must be the first item. */
  args?: string[];
  env?: Record<string, string>;
  /** Existence check for launcher-based specs (Node scripts, shell wrappers). */
  entryPath?: string;
  /** Human-readable command shown in Settings. */
  commandLabel?: string;
}

/**
 * LSP is deliberately bring-your-own-server. Jin detects the user's toolchain
 * and the language servers bundled in VS Code Marketplace extensions; it never
 * executes an extension's activation code. A bundled TypeScript LSP is always
 * available out of the box when the packaged app ships it.
 */
export const LANGUAGE_SERVERS: readonly LanguageServerSpec[] = [
  {
    id: "typescript",
    language: "TypeScript / React",
    extensions: [".ts", ".tsx", ".js", ".jsx"],
    commands: ["typescript-language-server", "vtsls"],
    installHint:
      "npm install -g typescript-language-server typescript (or install a server extension from the Marketplace)",
  },
  {
    id: "vue",
    language: "Vue",
    extensions: [".vue"],
    commands: ["vue-language-server", "volar-server"],
    installHint:
      "npm install -g @vue/language-server (or install Vue - Official from the Marketplace)",
  },
  {
    id: "python",
    language: "Python",
    extensions: [".py"],
    commands: ["pyright-langserver", "pylsp"],
    installHint:
      "pip install pyright (or install a Python language server extension from the Marketplace)",
  },
  {
    id: "java",
    language: "Java",
    extensions: [".java"],
    commands: ["jdtls", "java-language-server"],
    installHint:
      "Install Eclipse JDT Language Server (jdtls) and put `jdtls` on PATH, or install Language Support for Java from the Marketplace",
  },
  {
    id: "kotlin",
    language: "Kotlin",
    extensions: [".kt", ".kts"],
    commands: ["kotlin-language-server"],
    installHint: "Download fwcd/kotlin-language-server and put `kotlin-language-server` on PATH",
  },
  {
    id: "go",
    language: "Go",
    extensions: [".go"],
    commands: ["gopls"],
    installHint: "go install golang.org/x/tools/gopls@latest",
  },
  {
    id: "rust",
    language: "Rust",
    extensions: [".rs"],
    commands: ["rust-analyzer"],
    installHint:
      "rustup component add rust-analyzer, or install rust-analyzer from the Marketplace",
  },
  {
    id: "cpp",
    language: "C / C++",
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hxx", ".hh"],
    commands: ["clangd"],
    installHint:
      "Install clangd from your compiler toolchain, or install C/C++ from the Marketplace",
  },
];

function commandExists(command: string): boolean {
  if (existsSync(command)) return true;
  // Toolchain-completed PATH: a desktop-launched Jin misses
  // ~/.cargo/bin (rust-analyzer) & friends in its inherited PATH.
  if (findOnToolchainPath(command) !== null) return true;
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const result = spawnSync(finder, [command], {
      stdio: "ignore",
      timeout: 2000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function covers(spec: LanguageServerSpec, extensions: ReadonlySet<string>): boolean {
  return extensions.size === 0 || spec.extensions.some((extension) => extensions.has(extension));
}

function availableCommand(spec: LanguageServerSpec): string | null {
  if (spec.entryPath) {
    return existsSync(spec.entryPath) ? (spec.commands[0] ?? null) : null;
  }
  return spec.commands.find(commandExists) ?? null;
}

function statusFor(spec: LanguageServerSpec, found: string | null): LspStatus {
  const marketplace = spec.source === "marketplace";
  const bundled = spec.source === "bundled";
  const server = marketplace
    ? `${spec.displayName ?? spec.id}${spec.version ? ` v${spec.version}` : ""}`
    : (found ?? spec.commands[0] ?? spec.id);
  return {
    id: spec.id,
    language: spec.language,
    server,
    command:
      spec.commandLabel ??
      (marketplace ? (spec.entryPath ?? spec.commands[0] ?? spec.id) : spec.commands.join(" | ")),
    status: found ? "available" : "missing",
    installHint: spec.installHint,
    detail: marketplace
      ? found
        ? thisMarketplaceDetail(spec)
        : "The installed VS Code extension no longer contains its language-server entry."
      : bundled
        ? found
          ? "Bundled with Jin — runs out of the box, no install needed."
          : "The bundled TypeScript LSP entry is missing; run a full install to restore it."
        : found
          ? `Found ${found} on PATH`
          : "No language server found on PATH; scanning falls back to structural analysis.",
    ...(marketplace
      ? {
          source: "marketplace" as const,
          extensionId: spec.extensionId,
          version: spec.version,
          extensions: spec.extensions,
          installedAt: spec.installedAt,
        }
      : bundled
        ? { source: "bundled" as const, extensions: spec.extensions }
        : { source: "path" as const, extensions: spec.extensions }),
  };
}

function thisMarketplaceDetail(spec: LanguageServerSpec): string {
  const origin = spec.extensionId ? ` from ${spec.extensionId}` : "";
  return `Standalone language server${origin}${spec.version ? ` v${spec.version}` : ""}, downloaded from the VS Code Marketplace.`;
}

export function detectLanguageServers(
  files: readonly string[] = [],
  installed: readonly LanguageServerSpec[] = [],
): LspStatus[] {
  const extensions = new Set(
    files
      .map((file) => {
        const index = file.lastIndexOf(".");
        return index >= 0 ? file.slice(index).toLowerCase() : "";
      })
      .filter(Boolean),
  );
  const statuses: LspStatus[] = [];
  const covered = new Set<string>();

  // Bundled TypeScript LSP: always reported when the entry is present,
  // regardless of PATH. It wins over any PATH/marketplace duplicate for
  // .ts/.tsx/.js/.jsx so the user never needs a global install.
  const bundled = bundledTypeScriptSpec();
  if (bundled && covers(bundled, extensions)) {
    statuses.push(statusFor(bundled, availableCommand(bundled)));
    for (const extension of bundled.extensions) covered.add(extension);
  }

  // Explicit Marketplace installs win over PATH duplicates. This avoids running
  // two servers for the same language during one scan.
  for (const spec of installed) {
    if (!covers(spec, extensions)) continue;
    if (spec.extensions.some((extension) => covered.has(extension))) continue;
    const found = availableCommand(spec);
    statuses.push(statusFor(spec, found));
    if (found) {
      for (const extension of spec.extensions) covered.add(extension);
    }
  }

  for (const spec of LANGUAGE_SERVERS) {
    if (!covers(spec, extensions)) continue;
    if (spec.extensions.every((extension) => covered.has(extension))) continue;
    statuses.push(statusFor(spec, availableCommand(spec)));
  }

  return statuses;
}

export function languageServerSpecFor(
  status: LspStatus,
  installed: readonly LanguageServerSpec[] = [],
): LanguageServerSpec | null {
  // The bundled TypeScript server is reported by detectLanguageServers but
  // lives in neither list below; without this branch collectLspFacts
  // silently skipped it and TS diagnostics/symbols never actually ran.
  if (status.id === "typescript-bundled") return bundledTypeScriptSpec();
  return (
    installed.find((spec) => spec.id === status.id) ??
    LANGUAGE_SERVERS.find((spec) => spec.id === status.id) ??
    null
  );
}

export function languageServerStatusFor(
  language: string,
  files: readonly string[] = [],
  installed: readonly LanguageServerSpec[] = [],
): LspStatus | null {
  return (
    detectLanguageServers(files, installed).find(
      (status) =>
        status.language.toLowerCase().includes(language.toLowerCase()) ||
        status.id === language.toLowerCase(),
    ) ?? null
  );
}
