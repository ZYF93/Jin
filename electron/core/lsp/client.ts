import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { commandInvocation } from "../agent/shell";
import type { ScanMember } from "../scan/scanner";
import type { LanguageServerSpec } from "./registry";
import {
  applyRenameEdits,
  assertValidSymbolName,
  parseWorkspaceEdit,
  type RenamePlan,
} from "./semantic";

export interface LspFactSymbol {
  path: string;
  name: string;
  kind: ScanMember["kind"];
  /** 1-based and present only when the language server returned a source range. */
  line?: number;
  /** 1-based. */
  character?: number;
  detail: string;
}

export interface LspFactDiagnostic {
  path: string;
  line: number;
  character: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source: string;
}

export interface LspServerFacts {
  id: string;
  server: string;
  symbols: number;
  diagnostics: number;
  error?: string;
}

export interface LspFacts {
  symbols: LspFactSymbol[];
  diagnostics: LspFactDiagnostic[];
  servers: LspServerFacts[];
  collectedAt: string;
  /**
   * Files a server actually published diagnostics for (empty list = clean).
   * Absent in facts persisted before this field existed; the diagnostic
   * gate treats absent coverage as "no baseline", never as clean.
   */
  diagnosticFiles?: string[];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const SYMBOL_KINDS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enum-member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type-parameter",
};

export function symbolKind(kind: number): string {
  return SYMBOL_KINDS[kind] ?? "symbol";
}

function facetKind(kind: number): ScanMember["kind"] | null {
  const name = symbolKind(kind);
  if (name === "file" || name === "module" || name === "package" || name === "namespace") {
    return null;
  }
  if (name === "class" || name === "interface" || name === "struct" || name === "enum") {
    return "field";
  }
  if (name === "property" || name === "variable" || name === "constant" || name === "field") {
    return "property";
  }
  return "method";
}

export function languageIdForPath(path: string): string {
  const extension = extname(path).toLowerCase();
  if (extension === ".tsx") return "typescriptreact";
  if (extension === ".jsx") return "javascriptreact";
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") return "javascript";
  if (extension === ".vue") return "vue";
  if (extension === ".py") return "python";
  if (extension === ".java") return "java";
  if (extension === ".kt" || extension === ".kts") return "kotlin";
  if (extension === ".go") return "go";
  if (extension === ".rs") return "rust";
  if (extension === ".c") return "c";
  if (extension === ".h") return "c";
  if ([".cc", ".cpp", ".cxx", ".hpp", ".hxx", ".hh"].includes(extension)) return "cpp";
  return "typescript";
}

function serverArgs(spec: LanguageServerSpec, command: string): string[] {
  if (spec.id === "typescript-bundled") {
    // The bundled spec's `args` points at the CLI but carries no protocol
    // flag; launching without --stdio makes the server exit immediately.
    // This branch must precede the generic args return below.
    const cli = spec.entryPath ?? spec.args?.[0] ?? "";
    if (!cli) return [];
    return [cli, "--stdio"];
  }
  if (spec.args) return spec.args;
  const base = command.split(/[\\/]/).pop() ?? command;
  if (spec.id === "typescript" || spec.id === "vue") return ["--stdio"];
  if (spec.id === "python" && base.includes("pyright")) return ["--stdio"];
  return [];
}

function frame(message: Record<string, unknown>): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

interface RawSymbol {
  name?: unknown;
  kind?: unknown;
  detail?: unknown;
  range?: { start?: { line?: unknown; character?: unknown } };
  selectionRange?: { start?: { line?: unknown; character?: unknown } };
  location?: { range?: { start?: { line?: unknown; character?: unknown } } };
  containerName?: unknown;
  children?: unknown;
}

/** Flatten LSP DocumentSymbol/SymbolInformation responses into scan members. */
export function flattenDocumentSymbols(path: string, value: unknown, limit = 80): LspFactSymbol[] {
  const result: LspFactSymbol[] = [];
  const seen = new Set<string>();
  const visit = (raw: unknown): void => {
    if (result.length >= limit || !Array.isArray(raw)) return;
    for (const item of raw) {
      if (result.length >= limit) break;
      if (typeof item !== "object" || item === null) continue;
      const symbol = item as RawSymbol;
      if (typeof symbol.name !== "string" || typeof symbol.kind !== "number") continue;
      const kind = facetKind(symbol.kind);
      if (kind) {
        const start =
          symbol.selectionRange?.start ??
          symbol.range?.start ??
          symbol.location?.range?.start ??
          {};
        const line = typeof start.line === "number" ? start.line + 1 : undefined;
        const character = typeof start.character === "number" ? start.character + 1 : undefined;
        const key = `${kind}:${symbol.name}:${line ?? "unknown"}`;
        if (!seen.has(key)) {
          seen.add(key);
          result.push({
            path,
            name: symbol.name,
            kind,
            ...(line ? { line } : {}),
            ...(character ? { character } : {}),
            detail:
              typeof symbol.detail === "string"
                ? symbol.detail
                : typeof symbol.containerName === "string"
                  ? `${symbolKind(symbol.kind)} in ${symbol.containerName}`
                  : symbolKind(symbol.kind),
          });
        }
      }
      if (Array.isArray(symbol.children)) visit(symbol.children);
    }
  };
  visit(value);
  return result;
}

interface DiagnosticParams {
  uri?: unknown;
  diagnostics?: unknown;
}

interface RawDiagnostic {
  range?: { start?: { line?: unknown; character?: unknown } };
  severity?: unknown;
  message?: unknown;
  source?: unknown;
}

function severityName(value: unknown): LspFactDiagnostic["severity"] {
  if (value === 2) return "warning";
  if (value === 3) return "info";
  if (value === 4) return "hint";
  return "error";
}

function filePathFromUri(uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  try {
    return decodeURIComponent(new URL(uri).pathname).replace(/^\/([A-Za-z]:\/)/, "$1");
  } catch {
    return null;
  }
}

/**
 * Minimal JSON-RPC LSP client over stdio. Jin only needs document symbols and
 * published diagnostics; semantic layer/domain decisions stay with the LLM and
 * the human review step.
 */
export class LspClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly root: string;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly diagnostics = new Map<string, LspFactDiagnostic[]>();
  private readonly diagnosticSeen = new Set<string>();
  /** uri -> version last sent via didOpen/didChange. */
  private readonly openedDocuments = new Map<string, number>();
  private closed = false;
  private readonly workspaceUri: string;

  private constructor(child: ChildProcessWithoutNullStreams, root: string) {
    this.child = child;
    this.root = root;
    this.workspaceUri = pathToFileURL(root).href;
    child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    child.on("exit", () => this.failAll(new Error("LSP server exited")));
    child.on("error", (error) => this.failAll(error));
  }

  static async start(
    root: string,
    spec: LanguageServerSpec,
    command: string,
    timeoutMs = 10_000,
  ): Promise<LspClient> {
    const childEnv = { ...process.env, ...spec.env };
    // No shell:true string joining: a packaged process.execPath under
    // C:\\Program Files contains spaces and the joined command broke.
    // commandInvocation resolves bare/.cmd servers via PATHEXT and
    // passes real executables (with argv) through untouched.
    const invocation = commandInvocation(
      command,
      serverArgs(spec, command),
      process.platform,
      process.env.ComSpec,
      childEnv,
      undefined,
      root,
    );
    const child = spawn(invocation.executable, invocation.args, {
      cwd: root,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    }) as ChildProcessWithoutNullStreams;
    const client = new LspClient(child, root);
    try {
      await client.request(
        "initialize",
        {
          processId: process.pid,
          rootPath: root,
          rootUri: client.workspaceUri,
          workspaceFolders: [{ uri: client.workspaceUri, name: "jin-project" }],
          capabilities: {
            textDocument: {
              documentSymbol: { hierarchicalDocumentSymbolSupport: true },
              publishDiagnostics: { relatedInformation: false },
              rename: { prepareSupport: true },
            },
            workspace: {
              workspaceFolders: true,
              configuration: true,
            },
          },
          clientInfo: { name: "jin", version: "0.1.0" },
        },
        timeoutMs,
      );
      client.notify("initialized", {});
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private failAll(error: Error): void {
    this.closed = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      const fallbackEnd = this.buffer.indexOf("\n\n");
      const end = headerEnd >= 0 ? headerEnd : fallbackEnd;
      if (end < 0) return;
      const header = this.buffer.slice(0, end).toString("utf8");
      const separatorLength = headerEnd >= 0 ? 4 : 2;
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        this.buffer = this.buffer.slice(end + separatorLength);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = end + separatorLength;
      if (this.buffer.length < bodyStart + length) return;
      const body = this.buffer.slice(bodyStart, bodyStart + length).toString("utf8");
      this.buffer = this.buffer.slice(bodyStart + length);
      try {
        this.handle(JSON.parse(body) as Record<string, unknown>);
      } catch {
        // Ignore malformed frames; a broken server should not crash the app.
      }
    }
  }

  private handle(message: Record<string, unknown>): void {
    const id = typeof message.id === "number" ? message.id : null;
    if (id !== null && ("result" in message || "error" in message)) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error) {
        const error = message.error as { message?: unknown };
        pending.reject(
          new Error(typeof error.message === "string" ? error.message : "LSP request failed"),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== "string") return;
    if (message.method === "textDocument/publishDiagnostics") {
      this.acceptDiagnostics(message.params as DiagnosticParams);
      return;
    }
    if (id !== null) this.respondToServer(id, message.method, message.params);
  }

  private respondToServer(id: number, method: string, params: unknown): void {
    let result: unknown = null;
    if (method === "workspace/configuration") {
      const items = (params as { items?: unknown } | undefined)?.items;
      result = Array.isArray(items) ? items.map(() => null) : [];
    } else if (method === "workspace/workspaceFolders") {
      result = [{ uri: this.workspaceUri, name: "jin-project" }];
    }
    this.write({ jsonrpc: "2.0", id, result });
  }

  private acceptDiagnostics(params: DiagnosticParams | undefined): void {
    if (!params || typeof params.uri !== "string") return;
    const path = filePathFromUri(params.uri);
    const relative = path
      ? path.startsWith(this.root)
        ? path
            .slice(this.root.length)
            .replace(/^[/\\]/, "")
            .replace(/\\/g, "/")
        : null
      : null;
    if (!relative) return;
    const list: LspFactDiagnostic[] = [];
    if (Array.isArray(params.diagnostics)) {
      for (const raw of params.diagnostics) {
        if (typeof raw !== "object" || raw === null) continue;
        const diagnostic = raw as RawDiagnostic;
        const start = diagnostic.range?.start ?? {};
        list.push({
          path: relative,
          line: typeof start.line === "number" ? start.line + 1 : 1,
          character: typeof start.character === "number" ? start.character + 1 : 1,
          severity: severityName(diagnostic.severity),
          message: typeof diagnostic.message === "string" ? diagnostic.message : "Diagnostic",
          source: typeof diagnostic.source === "string" ? diagnostic.source : "",
        });
      }
    }
    this.diagnostics.set(relative, list);
    this.diagnosticSeen.add(relative);
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(frame(message));
    } catch {
      // The pending request will time out or reject on exit.
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 8000,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("LSP client is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  /**
   * Open (or refresh) a document with the server. Repeated didOpen for the
   * same uri is a protocol error on strict servers, so re-opens become
   * full-text didChange with a bumped version.
   */
  private openDocument(path: string): { uri: string; text: string } | null {
    const absolute = join(this.root, path);
    let text: string;
    try {
      text = readFileSync(absolute, "utf8");
    } catch {
      return null;
    }
    const uri = pathToFileURL(absolute).href;
    const version = (this.openedDocuments.get(uri) ?? 0) + 1;
    this.openedDocuments.set(uri, version);
    if (version === 1) {
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: languageIdForPath(path), version, text },
      });
    } else {
      this.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
    }
    return { uri, text };
  }

  async documentSymbols(
    path: string,
    timeoutMs = 4000,
  ): Promise<{ symbols: LspFactSymbol[]; diagnosticsSeen: boolean }> {
    const opened = this.openDocument(path);
    if (!opened) return { symbols: [], diagnosticsSeen: false };
    const { uri } = opened;
    const result = await this.request(
      "textDocument/documentSymbol",
      { textDocument: { uri } },
      timeoutMs,
    );
    return {
      symbols: flattenDocumentSymbols(path, result),
      diagnosticsSeen: this.diagnosticSeen.has(path),
    };
  }

  currentDiagnostics(path?: string): LspFactDiagnostic[] {
    if (path) return [...(this.diagnostics.get(path) ?? [])];
    return [...this.diagnostics.values()].flat();
  }

  /**
   * Files the server has actually published diagnostics for (possibly an
   * empty list = clean). This is the baseline-coverage set the diagnostic
   * gate needs: a file absent here was never checked, not checked-clean.
   */
  diagnosticFiles(): string[] {
    return [...this.diagnosticSeen];
  }

  /**
   * Ask whether the symbol at a 1-based position can be renamed.
   * Returns the current name when the server reports a range/placeholder,
   * null when rename is not available there.
   */
  async prepareRename(
    path: string,
    line: number,
    character: number,
    timeoutMs = 8000,
  ): Promise<{ name: string } | null> {
    const opened = this.openDocument(path);
    if (!opened) return null;
    const result = await this.request(
      "textDocument/prepareRename",
      {
        textDocument: { uri: opened.uri },
        position: { line: line - 1, character: character - 1 },
      },
      timeoutMs,
    );
    if (!result || typeof result !== "object") return null;
    const record = result as Record<string, unknown>;
    if (typeof record.placeholder === "string") return { name: record.placeholder };
    // Bare range response: read the name out of the document text.
    const range = (record.range ?? record) as {
      start?: { line?: unknown; character?: unknown };
      end?: { line?: unknown; character?: unknown };
    };
    const startLine = range.start?.line;
    const startChar = range.start?.character;
    const endChar = range.end?.character;
    if (
      typeof startLine === "number" &&
      typeof startChar === "number" &&
      typeof endChar === "number"
    ) {
      const text = opened.text.split("\n")[startLine] ?? "";
      const name = text.slice(startChar, endChar);
      return name ? { name } : null;
    }
    return null;
  }

  /**
   * Semantic rename: ask the server for a WorkspaceEdit and apply it to
   * in-memory contents, returning a staging-ready plan. Nothing is written
   * to disk here — the caller stages/commits through the usual scope and
   * review machinery. `loadContent` supplies current text for every file
   * the edit touches (defaults to reading from the project root).
   */
  async rename(
    path: string,
    line: number,
    character: number,
    newName: string,
    options: {
      timeoutMs?: number;
      expectedOldText?: string;
      loadContent?: (path: string) => string | null;
      /**
       * Files to open with the server before renaming. Some servers only
       * return edits for open documents, so callers that know the likely
       * referencing files (scan imports) should pass them; without this a
       * cross-file rename can silently miss unopened files.
       */
      contextFiles?: readonly string[];
    } = {},
  ): Promise<RenamePlan> {
    assertValidSymbolName(newName);
    for (const contextFile of options.contextFiles ?? []) {
      if (contextFile !== path) this.openDocument(contextFile);
    }
    const opened = this.openDocument(path);
    if (!opened) throw new Error(`Cannot rename in missing file: ${path}`);
    const result = await this.request(
      "textDocument/rename",
      {
        textDocument: { uri: opened.uri },
        position: { line: line - 1, character: character - 1 },
        newName,
      },
      options.timeoutMs ?? 15000,
    );
    if (!result) throw new Error(`Language server returned no rename edit for ${path}.`);
    const edits = parseWorkspaceEdit(result, this.root);
    if (edits.length === 0) {
      throw new Error(`Language server returned an empty rename edit for ${path}.`);
    }
    const contents = new Map<string, string>();
    for (const editPath of new Set(edits.map((edit) => edit.path))) {
      const content = options.loadContent
        ? options.loadContent(editPath)
        : (() => {
            try {
              return readFileSync(join(this.root, editPath), "utf8");
            } catch {
              return null;
            }
          })();
      if (content === null) {
        throw new Error(`Rename touches unreadable file: ${editPath}`);
      }
      contents.set(editPath, content);
    }
    return applyRenameEdits(edits, contents, {
      expectedOldText: options.expectedOldText,
      expectedNewText: newName,
    });
  }

  async waitForDiagnostics(timeoutMs = 600): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
  }

  /**
   * Shut the server down and wait until it has actually exited.
   * Fire-and-forget close leaked the server on Windows: spawn uses
   * shell:true there, so child.kill() only killed cmd.exe and the real
   * server (grandchild, cwd = project root) kept the directory locked.
   * Graceful shutdown/exit first, then a process-tree kill, waiting for
   * the exit event in both cases (bounded, never hangs the caller).
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const exited = new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) resolve();
      else this.child.once("exit", () => resolve());
    });
    const id = this.nextId++;
    this.write({ jsonrpc: "2.0", id, method: "shutdown", params: {} });
    this.notify("exit", {});
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000).unref()),
    ]);
    if (graceful) return;
    try {
      if (process.platform === "win32" && this.child.pid) {
        spawn("taskkill", ["/pid", String(this.child.pid), "/t", "/f"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        this.child.kill("SIGKILL");
      }
    } catch {
      // already gone
    }
    await Promise.race([
      exited,
      new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
    ]);
  }
}
