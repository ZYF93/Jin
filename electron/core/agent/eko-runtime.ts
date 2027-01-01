import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { canonicalExistingPath } from "../canonical-path";
import type { ArchOp, ArchSnapshot, Intent } from "../../../shared/ledger/types";
import type { ReuseCandidate, ReusePlan } from "../../../shared/ipc";
import {
  formatApprovedWriteScope,
  normalizeScopePaths,
  outOfScopeMessage,
} from "./implementation-scope";
import { applyUnifiedPatchFile, parseUnifiedPatch } from "./patch";
import { normalizeProjectPath } from "./path-safety";
import type { ProviderConfig } from "./provider";
import { createResilientProviderFetch, resilientProviderFetch } from "./provider";
import { formatSecretFindings, scanStagedContentForSecrets } from "./secret-scan";
import { runShell, shellResultText } from "./shell";
import { toolchainInstallHint } from "./toolchain";
import { runProjectChecks } from "../verify/verify";
import { readScanManifest } from "../scan/manifest";
import { grepFiles, globFiles } from "./code-search";
import { TodoList } from "./todo";
import { fetchPage, searchWeb } from "./web";
import { runHooks } from "./hooks";
import type { ToolActivityInput } from "../chat/tool-events";

export { normalizeProjectPath } from "./path-safety";

export const MAX_STAGED_BYTES = 2 * 1024 * 1024;
const MAX_READ_BYTES = 200 * 1024;
const MAX_ARCHITECTURE_NODES = 320;
const MAX_ARCHITECTURE_EDGES = 480;
export const MAX_EKO_STEPS = 32;

/**
 * Hard lookup sequence shared by implementation and read-only prompts.
 * Wording is deliberately imperative: a soft "prefer" hierarchy was
 * observed in real runs to lose to the model's grep/read_file habits, so
 * the prompt states a mandatory order, names what each tier answers, and
 * gives the anti-pattern explicitly. The tool wrapper enforces the first
 * step (see lookupGateError) so this is not prompt-only.
 */
export const TOOL_HIERARCHY_RULES = [
  "TOOL HIERARCHY — MANDATORY LOOKUP ORDER (not a preference). For every information need, walk the tiers in order and stop at the first tier that answers it:",
  "TIER 1 architecture facts: FIRST call architecture with a query (module name, file path, or symbol) before any other lookup. It answers: which module owns a file, module boundaries and responsibilities, parent/child structure, relations/dependencies, which symbol a node maps to, approved ops and scope. The injected graph summary counts as context, not as this call.",
  "TIER 2 LSP: lsp_symbols answers what a file defines and the exact line of each symbol; lsp_diagnostics answers what is broken in a file. Use these before opening any file — never read a file to find out what it contains. To rename a symbol across files use lsp_rename (semantic, staged for review) — never text search-and-replace.",
  "TIER 3 search_code: only for 'how is X already implemented / what can I reuse' after tiers 1-2.",
  "TIER 4 read_file: ONLY exact lines you are about to patch or quote, always with startLine/endLine around the line LSP gave you. Whole-file reads to explore are forbidden.",
  "TIER 5 grep/glob: LAST RESORT for exact strings or genuinely unmapped files tiers 1-4 cannot answer. Every grep/glob call must carry a why argument stating what tiers 1-4 failed to answer, and grep must be scoped with path or glob.",
  "FORBIDDEN anti-patterns: starting with grep/glob/read_file to explore; reading a whole file to learn its structure; re-searching ownership, boundaries, symbol locations or relations the architecture facts already state; using run_shell (cat/head/tail/grep/rg/find) as a lookup tool — shell is for checks/builds and verifying generated output exists (ls dist is fine), not for reading code. Piping check output through a filter without file operands (pnpm test 2>&1 | tail -n 50) is fine; giving that filter a file to read is not.",
  "Correct example: need to change session handling -> architecture(query='session') -> lsp_symbols(path from tier 1) -> read_file(startLine/endLine around the symbol) -> patch. Wrong example: grep('session') across the repo, then read three whole files.",
  "The tool layer enforces this: search_code/read_file/grep/glob are rejected until architecture or an LSP tool has been called in this run, and grep/glob without a why are rejected. Do not fight the gate; call tier 1.",
].join("\n");

/** Tools that count as consulting tier 1/2 for the lookup gate. */
const PRIMARY_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "architecture",
  "lsp_symbols",
  "lsp_diagnostics",
]);
/** Lower-tier lookups gated behind a tier 1/2 call in the same run. */
const GATED_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "search_code",
  "read_file",
  "grep",
  "glob",
]);

export function lookupGateError(toolName: string, consultedPrimary: boolean): string | null {
  if (consultedPrimary || !GATED_LOOKUP_TOOLS.has(toolName)) return null;
  return `Error: ${toolName} is a lower-tier lookup and no architecture/LSP fact has been consulted in this run yet. Call architecture first with a query (module name, file path, or symbol), or lsp_symbols if you already know the file. Only then use search_code, ranged read_file, or scoped grep/glob with a why.`;
}

/**
 * Shell commands that are really code lookup in disguise. run_shell is for
 * checks/builds; letting cat/grep/find through it silently bypasses the
 * whole hierarchy, which is exactly the habit this gate exists to break.
 *
 * One narrow exemption: a filter on the downstream side of a pipe with no
 * file operands only transforms the producer's output (`pnpm test 2>&1 |
 * tail -n 50`, `... | grep -i fail`) — that is truncating check output,
 * not reading code. The same filter standalone, after &&/;, with a file
 * operand, or fed by an input redirect is still a file read and rejected.
 */
const SHELL_LOOKUP_COMMANDS: ReadonlySet<string> = new Set([
  "cat",
  "less",
  "more",
  "ag",
  "ack",
  "find",
  "tree",
]);
// `ls` is deliberately NOT a lookup command: listing a directory reads
// no file content, and implementation runs legitimately verify that
// generated/output files exist (`ls dist`, `ls -la`) — architecture
// facts and glob cannot answer that for build artifacts. Path safety
// still applies in validateShellCommand (no absolute/traversal ls).

/** Commands allowed downstream of a pipe when they read only stdin. */
const SHELL_FILTER_COMMANDS: ReadonlySet<string> = new Set([
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "sed",
  "awk",
  "gawk",
  "mawk",
  "nawk",
]);

interface ShellSegment {
  text: string;
  /** Separator before this segment: start, a pipe, or &&/||/;/newline. */
  via: "start" | "pipe" | "other";
}

/** Split on unquoted &&, ||, ;, newline and pipes, remembering which. */
function splitShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let current = "";
  let via: ShellSegment["via"] = "start";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i];
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push({ text: current, via });
      current = "";
      via = "other";
      i++;
      continue;
    }
    if (two === "|&") {
      segments.push({ text: current, via });
      current = "";
      via = "pipe";
      i++;
      continue;
    }
    if (ch === "|") {
      segments.push({ text: current, via });
      current = "";
      via = "pipe";
      continue;
    }
    if (ch === ";" || ch === "\n") {
      segments.push({ text: current, via });
      current = "";
      via = "other";
      continue;
    }
    current += ch;
  }
  segments.push({ text: current, via });
  return segments;
}

/** Word tokens of one segment, quotes resolved, redirects kept as tokens. */
function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: "'" | '"' | null = null;
  const flush = () => {
    if (hasCurrent) tokens.push(current);
    current = "";
    hasCurrent = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < segment.length) current += segment[++i];
      else current += ch;
      hasCurrent = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCurrent = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i];
      hasCurrent = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === "<" || ch === ">") {
      // A pure-digit word glued to the operator is an fd number (2>&1),
      // not an operand; fold it into the redirect token.
      const fd = /^\d+$/.test(current) ? current : "";
      if (!fd) flush();
      current = "";
      hasCurrent = false;
      let op = fd;
      while (i < segment.length && "<>&".includes(segment[i]!)) op += segment[i++];
      // >&1 / <&0 style: trailing fd digits belong to the operator.
      while (i < segment.length && /\d/.test(segment[i]!)) op += segment[i++];
      i--;
      tokens.push(op);
      continue;
    }
    current += ch;
    hasCurrent = true;
  }
  flush();
  return tokens;
}

const isRedirectToken = (token: string): boolean => /^\d*[<>]/.test(token);
const isInputRedirect = (token: string): boolean => /^\d*</.test(token);

/** Drop wrappers (env/time/command/...) so the real command is checked. */
function unwrapShellCommand(tokens: string[]): string[] {
  let rest = tokens;
  for (;;) {
    const first = (rest[0] ?? "").replace(/^[({]+/, "");
    const head = first.split("/").pop()!.toLowerCase();
    if (first === "" && rest.length > 1) {
      rest = rest.slice(1);
      continue;
    }
    if (!["env", "command", "time", "nice", "stdbuf", "sudo", "nohup"].includes(head)) {
      return first === rest[0] ? rest : [first, ...rest.slice(1)];
    }
    rest = rest.slice(1);
    // Skip the wrapper's own flags and VAR=value assignments; flags that
    // take a separate argument consume the next token too.
    while (rest.length > 0) {
      const token = rest[0]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        rest = rest.slice(1);
      } else if (["-u", "-g", "-n", "-i", "-o", "-e", "--unset"].includes(token)) {
        rest = rest.slice(2);
      } else if (token.startsWith("-") && token.length > 1) {
        rest = rest.slice(1);
      } else {
        break;
      }
    }
  }
}

interface FilterArgSpec {
  /** Short options that consume an argument (attached or next token). */
  shortArg: string;
  longArg: ReadonlySet<string>;
  /** Options that read/write files or execute: never a pure stdin filter. */
  dangerousShort: string;
  dangerousLong: ReadonlySet<string>;
  /** Short option supplying the pattern/script (-e), if any. */
  patternShort?: string;
  patternLong?: string;
}

const FILTER_ARG_SPECS: Record<string, FilterArgSpec> = {
  head: {
    shortArg: "nc",
    longArg: new Set(["lines", "bytes"]),
    dangerousShort: "",
    dangerousLong: new Set(),
  },
  tail: {
    shortArg: "ncs",
    longArg: new Set(["lines", "bytes", "sleep-interval", "pid", "max-unchanged-stats"]),
    dangerousShort: "fF",
    dangerousLong: new Set(["follow", "retry"]),
  },
  grep: {
    shortArg: "emABCDd",
    longArg: new Set([
      "regexp",
      "max-count",
      "after-context",
      "before-context",
      "context",
      "devices",
      "directories",
      "label",
    ]),
    dangerousShort: "frR",
    dangerousLong: new Set([
      "file",
      "recursive",
      "dereference-recursive",
      "exclude-from",
      "include",
      "exclude",
      "exclude-dir",
    ]),
    patternShort: "e",
    patternLong: "regexp",
  },
  rg: {
    shortArg: "emABCDgtTjMr",
    longArg: new Set([
      "regexp",
      "max-count",
      "after-context",
      "before-context",
      "context",
      "glob",
      "iglob",
      "type",
      "type-not",
      "threads",
      "max-columns",
      "max-depth",
      "replace",
    ]),
    dangerousShort: "f",
    dangerousLong: new Set(["file", "files", "pre", "pre-glob"]),
    patternShort: "e",
    patternLong: "regexp",
  },
  wc: {
    shortArg: "",
    longArg: new Set(),
    dangerousShort: "",
    dangerousLong: new Set(["files0-from"]),
  },
  sort: {
    shortArg: "ktST",
    longArg: new Set([
      "key",
      "field-separator",
      "buffer-size",
      "parallel",
      "temporary-directory",
      "sort",
    ]),
    dangerousShort: "o",
    dangerousLong: new Set(["output", "random-source", "compress-program", "files0-from"]),
  },
  uniq: {
    shortArg: "fsw",
    longArg: new Set(["skip-fields", "skip-chars", "check-chars"]),
    dangerousShort: "",
    dangerousLong: new Set(),
  },
  cut: {
    shortArg: "dfcb",
    longArg: new Set(["delimiter", "fields", "characters", "bytes", "output-delimiter"]),
    dangerousShort: "",
    dangerousLong: new Set(),
  },
  tr: { shortArg: "", longArg: new Set(), dangerousShort: "", dangerousLong: new Set() },
  sed: {
    shortArg: "el",
    longArg: new Set(["expression", "line-length"]),
    dangerousShort: "fi",
    dangerousLong: new Set(["file", "in-place"]),
    patternShort: "e",
    patternLong: "expression",
  },
  awk: {
    shortArg: "FveW",
    longArg: new Set(["field-separator", "variable", "assign", "source"]),
    dangerousShort: "fEi",
    dangerousLong: new Set(["file", "exec", "include"]),
    patternShort: "e",
    patternLong: "source",
  },
};
FILTER_ARG_SPECS.egrep = FILTER_ARG_SPECS.grep!;
FILTER_ARG_SPECS.fgrep = FILTER_ARG_SPECS.grep!;
FILTER_ARG_SPECS.gawk = FILTER_ARG_SPECS.awk!;
FILTER_ARG_SPECS.mawk = FILTER_ARG_SPECS.awk!;
FILTER_ARG_SPECS.nawk = FILTER_ARG_SPECS.awk!;

/**
 * True when a pipe-downstream filter reads only stdin: no file operands,
 * no input redirect, no file-reading/executing options. Anything the
 * parser cannot account for counts as a file read (fail closed).
 */
function isStdinOnlyFilter(head: string, args: string[]): boolean {
  const spec = FILTER_ARG_SPECS[head];
  if (!spec) return false;
  // Operands remember whether they appeared before the first pattern
  // option (-e/--expression/--source/--regexp). A script/pattern written
  // before -e (`sed -n '1,5p' -e 's/a/b/'`, `grep fail -e error`) is
  // output filtering the model intended, not a file operand; an operand
  // after -e is a file in the real tools and stays rejected.
  const operands: Array<{ value: string; beforePattern: boolean }> = [];
  const patternScripts: string[] = [];
  let patternFromOption = false;
  let optionsDone = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (isRedirectToken(token)) {
      if (isInputRedirect(token)) return false;
      // Output redirect: skip its target word when not glued to the op.
      if (/^\d*>>?$/.test(token)) i++;
      continue;
    }
    if (!optionsDone && token === "--") {
      optionsDone = true;
      continue;
    }
    if (!optionsDone && /^[-+]\d+$/.test(token) && (head === "head" || head === "tail")) {
      continue; // old-style -50 / +50 line count
    }
    if (!optionsDone && token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if (spec.dangerousLong.has(name)) return false;
      if (spec.longArg.has(name) && eq === -1 && i + 1 >= args.length) return false;
      if (name === spec.patternLong) {
        patternFromOption = true;
        patternScripts.push(eq === -1 ? args[i + 1]! : token.slice(eq + 1));
      }
      if (spec.longArg.has(name) && eq === -1) i++;
      continue;
    }
    if (!optionsDone && token.startsWith("-") && token.length > 1) {
      let consumedNext = false;
      for (let j = 1; j < token.length; j++) {
        const flag = token[j]!;
        if (spec.dangerousShort.includes(flag)) return false;
        if (spec.shortArg.includes(flag)) {
          // Rest of the token is the argument, else the next token is.
          const value = j < token.length - 1 ? token.slice(j + 1) : args[i + 1];
          if (value === undefined) return false;
          if (flag === spec.patternShort) {
            patternFromOption = true;
            patternScripts.push(value);
          }
          if (j === token.length - 1) consumedNext = true;
          break;
        }
        if (flag === spec.patternShort) patternFromOption = true;
      }
      if (consumedNext) i++;
      continue;
    }
    operands.push({ value: token, beforePattern: !patternFromOption });
  }

  const values = operands.map((operand) => operand.value);
  const stdinOnly = (list: string[]) => list.every((operand) => operand === "-");
  const looksLikeFilePath = (value: string): boolean =>
    /^(\/|\.\/|\.\.\/|~\/)/.test(value) ||
    /\/[^/\s]+\.[A-Za-z0-9]{1,10}$/.test(value) ||
    /^[^/\s]+\.[A-Za-z0-9]{1,10}$/.test(value);
  // Split operands around the pattern option for script/pattern tools:
  // at most one pre-option operand may be the script/pattern (checked by
  // the caller); everything else must be stdin ("-") or a var assignment.
  const splitAroundPattern = (): { script: string | null; rest: string[] } | null => {
    if (!patternFromOption) {
      if (values.length === 0) return null;
      return { script: values[0]!, rest: values.slice(1) };
    }
    const before = operands.filter((operand) => operand.beforePattern);
    const after = operands.filter((operand) => !operand.beforePattern).map((o) => o.value);
    if (before.length > 1) return null;
    return { script: before[0]?.value ?? null, rest: after };
  };

  switch (head) {
    case "tr":
      return true; // operands are character sets, never files
    case "grep":
    case "egrep":
    case "fgrep":
    case "rg": {
      // One operand is the pattern; a second (other than "-" stdin) is a file.
      if (!patternFromOption) {
        return values.length === 1 || (values.length === 2 && values[1] === "-");
      }
      const split = splitAroundPattern();
      if (!split) return false;
      if (split.script !== null && looksLikeFilePath(split.script)) return false;
      return stdinOnly(split.rest);
    }
    case "awk":
    case "gawk":
    case "mawk":
    case "nawk": {
      const isVarAssign = (value: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
      let scripts = [...patternScripts];
      let rest: string[];
      if (!patternFromOption) {
        if (values.length === 0) return false;
        scripts.push(values[0]!);
        rest = values.slice(1);
      } else {
        const before = operands.filter((operand) => operand.beforePattern);
        const programs = before.filter((o) => o.value !== "-" && !isVarAssign(o.value));
        if (programs.length > 1) return false;
        if (programs.length === 1) {
          const program = programs[0]!.value;
          if (!/[{}$]|\b(BEGIN|END|print|printf)\b|^\//.test(program)) return false;
          scripts.push(program);
        }
        rest = [
          ...before.filter((o) => o.value === "-" || isVarAssign(o.value)).map((o) => o.value),
          ...operands.filter((operand) => !operand.beforePattern).map((o) => o.value),
        ];
      }
      // getline/system() inside any program (positional or -e/--source)
      // reads files / runs commands no matter what stdin holds.
      if (scripts.some((program) => /\bgetline\b|\bsystem\s*\(/.test(program))) return false;
      return rest.every((operand) => operand === "-" || isVarAssign(operand));
    }
    case "sed": {
      const split = splitAroundPattern();
      if (!split) return false;
      const scripts = [...patternScripts];
      if (split.script !== null) {
        if (patternFromOption) {
          // The pre--e operand only counts as a script when it looks
          // like one; a path there is a file the real sed would read.
          const scriptLike =
            /^\/[^/]+\/[a-z!](;|$)/.test(split.script) ||
            (!looksLikeFilePath(split.script) &&
              (/^[\d$]/.test(split.script) ||
                /^s[^\w\s]/.test(split.script) ||
                /^y[^\w\s]/.test(split.script) ||
                /^[a-z]$/.test(split.script)));
          if (!scriptLike) return false;
        }
        scripts.push(split.script);
      }
      // r/w/e commands (optionally address-prefixed) and s///e, s///w
      // reach files or execute, in positional and -e scripts alike.
      for (const script of scripts) {
        if (/(^|[;{}])\s*(?:\d+|\$|\/[^/]*\/)?\s*[rRwWe](\s|;|$)/.test(script)) return false;
        if (/\/[a-z]*[ew](\s|;|$)/.test(script)) return false;
      }
      return stdinOnly(split.rest);
    }
    default:
      // head/tail/wc/sort/uniq/cut: every operand is an input file.
      return stdinOnly(values);
  }
}

/** Inner commands of $(...), <(...), >(...) and `...` substitutions. */
function shellSubstitutions(command: string): string[] {
  const inners: string[] = [];
  let inSingle = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "'" && command[i - 1] !== "\\") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "`") {
      const end = command.indexOf("`", i + 1);
      if (end !== -1) {
        inners.push(command.slice(i + 1, end));
        i = end;
      }
      continue;
    }
    if ((ch === "$" || ch === "<" || ch === ">") && command[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      for (; j < command.length && depth > 0; j++) {
        if (command[j] === "(") depth++;
        else if (command[j] === ")") depth--;
      }
      inners.push(command.slice(i + 2, depth === 0 ? j - 1 : j));
      i = j - 1;
    }
  }
  return inners;
}

export function shellLookupError(command: string): string | null {
  // A lookup hidden in a substitution is still a lookup, wherever it sits.
  for (const inner of shellSubstitutions(command)) {
    const innerError = shellLookupError(inner);
    if (innerError) return innerError;
  }
  const segments = splitShellSegments(command);
  let previousHadCommand = false;
  for (const segment of segments) {
    const tokens = unwrapShellCommand(tokenizeShellSegment(segment.text));
    if (tokens.length === 0) {
      previousHadCommand = false;
      continue;
    }
    const head = tokens[0]!.split("/").pop()!.toLowerCase();
    const args = tokens.slice(1);
    const reject = () =>
      `Error: run_shell is for checks/builds, not code lookup ("${head}" rejected). Piping check output through a filter without file operands is fine (pnpm test 2>&1 | tail -n 50); reading files through shell is not. Use architecture(query) first, then lsp_symbols/lsp_diagnostics, then ranged read_file; scoped grep/glob with a why is the last resort.`;

    if (head === "xargs") {
      // xargs turns stdin lines into arguments: `... | xargs cat` reads
      // the files named upstream, and -a reads the list from a file.
      const inner = unwrapShellCommand(args.filter((token) => !token.startsWith("-")));
      const innerHead = (inner[0] ?? "").split("/").pop()!.toLowerCase();
      if (
        args.some((token) => token === "-a" || token.startsWith("--arg-file")) ||
        SHELL_LOOKUP_COMMANDS.has(innerHead) ||
        SHELL_FILTER_COMMANDS.has(innerHead)
      ) {
        return reject();
      }
      previousHadCommand = true;
      continue;
    }

    const isGitLookup =
      head === "git" && ["grep", "ls-files", "show", "cat-file"].includes(args[0] ?? "");
    if (SHELL_LOOKUP_COMMANDS.has(head) || isGitLookup) return reject();

    if (SHELL_FILTER_COMMANDS.has(head)) {
      const downstreamOfPipe = segment.via === "pipe" && previousHadCommand;
      if (!downstreamOfPipe || !isStdinOnlyFilter(head, args)) return reject();
    }
    previousHadCommand = true;
  }
  return null;
}

const configuredEkoModules = new WeakSet<object>();
export { configuredEkoModules };

export interface StagedEdit {
  path: string;
  content?: string;
  delete?: boolean;
}

/**
 * Virtual file system used by the Eko tool loop. Eko may read real files, but
 * every write/delete is staged in memory until the run finishes. The session
 * then applies the staged edits through its existing atomic writer, after the
 * run has been cancelled, audited or discarded as a whole.
 */
export class StagedWorkspace {
  private readonly root: string;
  private readonly maxBytes: number;
  /**
   * Exact paths the write tools may stage, or null when the caller supplied
   * no scope (legacy unrestricted staging; the session still enforces its
   * scope at commit time). An empty set denies every write. Reads are never
   * scope-restricted.
   */
  private readonly allowedPaths: ReadonlySet<string> | null;
  private readonly staged = new Map<string, { content: string | null }>();
  /** Pre-run disk content per path, captured on first stage (secret scan baseline). */
  private readonly originals = new Map<string, string | null>();
  private readonly diskWrites = new Set<string>();
  /** Write-tool calls made during this run (seeding retained edits excluded). */
  private touchedCount = 0;

  constructor(
    root: string,
    maxBytes = MAX_STAGED_BYTES,
    allowedPaths?: Iterable<string>,
    /**
     * Fired after every staging mutation with the full staged snapshot
     * (batch B item 12). The session persists it incrementally for a
     * single worker, so an abort/crash mid-run retains the edits made
     * so far instead of losing them with the thrown run.
     */
    private readonly onChange?: (edits: StagedEdit[]) => void,
    private readonly onSnapshotError?: (message: string) => void,
  ) {
    this.root = root;
    this.maxBytes = maxBytes;
    this.allowedPaths = allowedPaths === undefined ? null : normalizeScopePaths(allowedPaths);
  }

  /** Last snapshot-callback failure, for the caller to surface (M18). */
  snapshotError: string | null = null;

  private notifyChange(): void {
    try {
      this.onChange?.(this.toEdits());
      this.snapshotError = null;
    } catch (error) {
      // Snapshot persistence must never fail staging, but swallowing it
      // silently let the UI promise "Stop retains staged" while nothing
      // was landing on disk. Record it; the session announces it.
      this.snapshotError = error instanceof Error ? error.message : String(error);
      this.onSnapshotError?.(this.snapshotError);
    }
  }

  /**
   * Reject an out-of-scope write at tool-call time, with the approved range
   * in the message, so the model redirects the edit instead of spending its
   * step budget on a batch the session would refuse whole at commit time.
   * `relative` must already be canonical (normalizeProjectPath output), the
   * same form the commit-time scope check compares against.
   */
  private assertInScope(relative: string): void {
    if (this.allowedPaths && !this.allowedPaths.has(relative)) {
      throw new Error(outOfScopeMessage(relative, this.allowedPaths));
    }
  }

  get size(): number {
    return this.staged.size;
  }

  /** Project-relative paths currently staged (for affected-package checks). */
  get stagedPaths(): string[] {
    return [...this.staged.keys()];
  }

  /** Staging calls made by the agent in this run; seeded edits do not count. */
  get touched(): number {
    return this.touchedCount;
  }

  /**
   * Seed edits retained from a previous failed attempt so a retry fixes them
   * in place instead of re-deriving the change. Scope is still enforced.
   */
  seed(edits: readonly StagedEdit[]): void {
    for (const edit of edits) {
      const relative = normalizeProjectPath(edit.path);
      this.assertInScope(relative);
      if (edit.delete === true || edit.content === undefined) {
        this.staged.set(relative, { content: null });
      } else {
        if (Buffer.byteLength(edit.content, "utf8") > this.maxBytes) {
          throw new Error(
            `Content exceeds the ${Math.round(this.maxBytes / 1024)} KB edit limit: ${relative}`,
          );
        }
        // Retained edits re-enter through seed(), not stageWrite(); scan
        // them too or a secret staged once rides every retry unscanned.
        let original: string | null = null;
        try {
          const absolute = join(this.root, relative);
          if (existsSync(absolute) && statSync(absolute).isFile()) {
            original = readFileSync(absolute, "utf8");
          }
        } catch {
          original = null;
        }
        const findings = scanStagedContentForSecrets(relative, edit.content, original);
        if (findings.length > 0) {
          throw new Error(
            `Refusing to seed retained edit ${relative}: it looks like it contains ` +
              `secrets (${formatSecretFindings(findings)}).`,
          );
        }
        this.staged.set(relative, { content: edit.content });
      }
      this.diskWrites.add(relative);
    }
    // No notifyChange on seed (H11): seeding retained edits must not
    // immediately overwrite retained.json with a degraded
    // "incremental snapshot" record (losing stage/reason/evidence)
    // before the worker has done anything. The first real staging
    // mutation notifies with the full seeded+new snapshot.
  }

  /**
   * Materialize the staged edits onto disk for the duration of `run`, then
   * restore the exact prior disk state. Project checks and shell commands
   * must judge the NEW code, not the pre-edit snapshot; restoring afterwards
   * keeps the session's original-content baselines (read from this workspace
   * after the run) intact.
   */
  async withMaterialized<T>(run: () => Promise<T>): Promise<T> {
    const snapshot = new Map<string, Buffer | null>();
    const rootReal = canonicalExistingPath(this.root);
    for (const [relative, value] of this.staged) {
      const absolute = join(this.root, relative);
      // A symlinked parent (or the file itself) pointing outside the
      // workspace would materialize the staged edit onto a real file
      // outside it, and the restore pass would then overwrite that file
      // again. Refuse before touching anything.
      let cursor = this.root;
      for (const segment of relative.split("/")) {
        cursor = join(cursor, segment);
        let stat;
        try {
          stat = lstatSync(cursor);
        } catch {
          break; // Missing tail: mkdir/write below creates real dirs.
        }
        if (stat.isSymbolicLink()) {
          const real = canonicalExistingPath(cursor);
          if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
            throw new Error(
              `Refusing to materialize ${relative}: ${segment} is a symlink escaping the workspace.`,
            );
          }
        }
      }
      if (!snapshot.has(absolute)) {
        snapshot.set(absolute, existsSync(absolute) ? readFileSync(absolute) : null);
      }
      if (value.content === null) {
        if (existsSync(absolute)) unlinkSync(absolute);
      } else {
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, value.content, "utf8");
      }
    }
    try {
      return await run();
    } finally {
      for (const [absolute, original] of snapshot) {
        try {
          if (original === null) {
            if (existsSync(absolute)) unlinkSync(absolute);
          } else {
            mkdirSync(dirname(absolute), { recursive: true });
            writeFileSync(absolute, original);
          }
        } catch {
          // Best effort: the workspace is disposable either way.
        }
      }
    }
  }

  read(path: string): string {
    const relative = normalizeProjectPath(path);
    const pending = this.staged.get(relative);
    if (pending) {
      if (pending.content === null) throw new Error(`File was deleted in this run: ${relative}`);
      return pending.content;
    }
    const rootReal = canonicalExistingPath(this.root);
    const absolute = resolve(rootReal, relative);
    if (absolute !== rootReal && !absolute.startsWith(`${rootReal}${sep}`)) {
      throw new Error(`File escapes the workspace: ${relative}`);
    }
    if (!existsSync(absolute)) throw new Error(`File does not exist: ${relative}`);
    const real = canonicalExistingPath(absolute);
    if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
      throw new Error(`File resolves outside the workspace: ${relative}`);
    }
    const stats = statSync(absolute);
    if (!stats.isFile()) throw new Error(`Not a file: ${relative}`);
    if (stats.size > MAX_READ_BYTES) {
      throw new Error(`File is larger than ${Math.round(MAX_READ_BYTES / 1024)} KB: ${relative}`);
    }
    const buffer = readFileSync(absolute);
    if (buffer.includes(0)) throw new Error(`Binary file cannot be read as text: ${relative}`);
    return buffer.toString("utf8");
  }

  stageWrite(path: string, content: string): { path: string; bytes: number } {
    const relative = normalizeProjectPath(path);
    this.assertInScope(relative);
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > this.maxBytes) {
      throw new Error(
        `Content exceeds the ${Math.round(this.maxBytes / 1024)} KB edit limit: ${relative}`,
      );
    }
    // Diff secret scan at the staging choke point (write_file and
    // apply_patch both land here): only lines added vs the pre-run
    // original count, findings are redacted, and the edit is refused
    // whole so the model re-stages with an env reference instead.
    if (!this.originals.has(relative)) {
      const absolute = join(this.root, relative);
      let original: string | null = null;
      try {
        if (existsSync(absolute) && statSync(absolute).isFile()) {
          original = readFileSync(absolute, "utf8");
        }
      } catch {
        original = null;
      }
      this.originals.set(relative, original);
    }
    const findings = scanStagedContentForSecrets(
      relative,
      content,
      this.originals.get(relative) ?? null,
    );
    if (findings.length > 0) {
      throw new Error(
        `Refusing to stage ${relative}: added lines look like secrets ` +
          `(${formatSecretFindings(findings)}). Read the value from an environment ` +
          `variable or secret store instead of writing it into the project. ` +
          `For a fake test fixture use an obviously fake value that does not match a real credential format.`,
      );
    }
    this.staged.set(relative, { content });
    this.diskWrites.add(relative);
    this.touchedCount += 1;
    this.notifyChange();
    return { path: relative, bytes };
  }

  /**
   * Stage several files atomically: every path is scope/size/secret
   * checked before any is staged, so a multi-file edit (LSP rename)
   * with one out-of-scope file stages nothing instead of half a rename.
   */
  stageWritesAtomic(entries: ReadonlyArray<{ path: string; content: string }>): string[] {
    const normalized = entries.map((entry) => ({
      path: normalizeProjectPath(entry.path),
      content: entry.content,
    }));
    for (const entry of normalized) {
      this.assertInScope(entry.path);
      if (Buffer.byteLength(entry.content, "utf8") > this.maxBytes) {
        throw new Error(
          `Content exceeds the ${Math.round(this.maxBytes / 1024)} KB edit limit: ${entry.path}`,
        );
      }
    }
    // stageWrite re-checks secrets per file; pre-scan so a secret in the
    // last file cannot leave earlier files staged.
    for (const entry of normalized) {
      let original: string | null = null;
      try {
        original = this.read(entry.path);
      } catch {
        original = null;
      }
      const findings = scanStagedContentForSecrets(entry.path, entry.content, original);
      if (findings.length > 0) {
        throw new Error(
          `Refusing to stage ${entry.path}: added lines look like secrets ` +
            `(${formatSecretFindings(findings)}).`,
        );
      }
    }
    for (const entry of normalized) this.stageWrite(entry.path, entry.content);
    return normalized.map((entry) => entry.path);
  }

  stageDelete(path: string): { path: string; existed: boolean } {
    const relative = normalizeProjectPath(path);
    this.assertInScope(relative);
    const existed = this.staged.has(relative)
      ? this.staged.get(relative)?.content !== null
      : existsSync(join(this.root, relative));
    this.staged.set(relative, { content: null });
    this.diskWrites.add(relative);
    this.touchedCount += 1;
    this.notifyChange();
    return { path: relative, existed };
  }

  /**
   * Apply a unified diff to the staged view without touching disk. New files
   * must use `--- /dev/null`; a patch against an existing file is applied to
   * the pending staged content when the same run already wrote it.
   */
  stagePatch(
    patchText: string,
    fallbackPath?: string,
  ): Array<{ path: string; isNew: boolean; isDelete: boolean }> {
    const files = parseUnifiedPatch(patchText, fallbackPath);
    // Scope-check every target before staging any of them, so a multi-file
    // patch with one out-of-scope file stages nothing instead of half a patch.
    for (const file of files) this.assertInScope(file.path);
    const results: Array<{ path: string; isNew: boolean; isDelete: boolean }> = [];
    for (const file of files) {
      const pending = this.staged.get(file.path);
      const existsOnDisk = existsSync(join(this.root, file.path));
      const current = pending ? pending.content : existsOnDisk ? this.read(file.path) : null;
      if (file.isNew) {
        if (current !== null) {
          throw new Error(
            `File already exists: ${file.path}. Patch it instead of creating it, or use write_file.`,
          );
        }
        const content = applyUnifiedPatchFile("", file);
        if (content === null) throw new Error(`New-file patch produced no content: ${file.path}`);
        this.stageWrite(file.path, content);
      } else if (file.isDelete) {
        if (current === null) throw new Error(`Cannot delete a missing file: ${file.path}`);
        const content = applyUnifiedPatchFile(current, file);
        if (content !== null) {
          throw new Error(`Deletion patch for ${file.path} did not remove the whole file`);
        }
        this.stageDelete(file.path);
      } else {
        if (current === null) {
          throw new Error(
            `File does not exist: ${file.path}. Use a new-file patch with --- /dev/null or write_file.`,
          );
        }
        const content = applyUnifiedPatchFile(current, file);
        if (content === null) throw new Error(`Patch unexpectedly deleted ${file.path}`);
        this.stageWrite(file.path, content);
      }
      results.push({ path: file.path, isNew: file.isNew, isDelete: file.isDelete });
    }
    return results;
  }

  /** Only changed files, in stable path order, converted to session edit records. */
  toEdits(): StagedEdit[] {
    return [...this.staged.entries()]
      .filter(([path]) => this.diskWrites.has(path))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([path, value]) =>
        value.content === null ? { path, delete: true as const } : { path, content: value.content },
      );
  }
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Compact architecture context for the coder. The full JSON snapshot can be
 * enormous; the agent only needs identities, paths, responsibilities and
 * relationships to keep code aligned with the approved layers.
 */
export function architectureSummary(snapshot: ArchSnapshot, intent: Intent | null = null): string {
  const relevant = new Set<string>();
  for (const item of intent?.nodeIntents ?? []) {
    relevant.add(item.nodeId);
    if (item.facetId) relevant.add(item.facetId);
  }
  const nodes = Object.values(snapshot.nodes).sort((left, right) => {
    const rel = Number(relevant.has(right.id)) - Number(relevant.has(left.id));
    if (rel !== 0) return rel;
    const order = { L0: 0, L1: 1, facet: 2 } as const;
    if (left.level !== right.level) return order[left.level] - order[right.level];
    return left.name.localeCompare(right.name);
  });
  const lines = nodes.slice(0, MAX_ARCHITECTURE_NODES).map((node) => {
    const parent = node.parentId ? snapshot.nodes[node.parentId] : undefined;
    const parentText = parent ? ` parent=${parent.name}` : "";
    const symbol = node.symbol ? ` symbol=${node.symbol}` : "";
    return `${node.id} | ${node.level}/${node.kind} | ${node.name} | file=${node.file || node.path || "-"}${symbol} | ${clip(node.responsibility, 160)}${parentText}`;
  });
  if (nodes.length > MAX_ARCHITECTURE_NODES) {
    lines.push(
      `… ${nodes.length - MAX_ARCHITECTURE_NODES} more nodes omitted; query the architecture tool by name/file/symbol instead of reading files.`,
    );
  }
  const edges = Object.values(snapshot.edges)
    .slice(0, MAX_ARCHITECTURE_EDGES)
    .map((edge) => `${edge.from} -[${edge.kind}]-> ${edge.to}`);
  const parts = [
    `ARCHITECTURE (${nodes.length} nodes, ${Object.keys(snapshot.edges).length} edges)`,
    ...lines,
  ];
  if (edges.length > 0) parts.push("EDGES", ...edges);
  if (intent) {
    parts.push(
      "CURRENT INTENT",
      `${intent.title}: ${intent.goal}`,
      ...intent.nodeIntents.map(
        (item) => `- ${item.nodeId}${item.facetId ? `#${item.facetId}` : ""}: ${item.statement}`,
      ),
    );
  }
  return parts.join("\n");
}

/**
 * Match existing architecture facts (L0/L1/facet, file ownership, symbol,
 * responsibility, relations) for a query, so the implementation agent can
 * answer "where does X live / who owns Y / what depends on Z" from the
 * approved graph instead of re-reading and re-searching source files.
 */
export function architectureFactLookup(
  snapshot: ArchSnapshot,
  intent: Intent | null,
  query: string,
): string {
  const needle = query.trim().toLowerCase();
  if (!needle) return architectureSummary(snapshot, intent);
  const all = Object.values(snapshot.nodes);
  const matched = all.filter((node) =>
    [node.id, node.name, node.file, node.path, node.symbol, node.responsibility, node.kind]
      .join("\n")
      .toLowerCase()
      .includes(needle),
  );
  if (matched.length === 0) {
    return `No architecture fact matches "${query}". The graph has ${all.length} nodes; try a module name, file path, or symbol from the approved scope before falling back to scoped grep.`;
  }
  const keep = new Set<string>();
  for (const node of matched.slice(0, 40)) {
    keep.add(node.id);
    if (node.parentId) keep.add(node.parentId);
    for (const child of all) if (child.parentId === node.id) keep.add(child.id);
  }
  const lines = all
    .filter((node) => keep.has(node.id))
    .map((node) => {
      const parent = node.parentId ? snapshot.nodes[node.parentId] : undefined;
      return `${node.level}/${node.kind} ${node.name} | file=${node.file || node.path || "-"}${node.symbol ? ` symbol=${node.symbol}` : ""}${parent ? ` parent=${parent.name}` : ""} | ${clip(node.responsibility, 200)}`;
    });
  const relations = Object.values(snapshot.edges)
    .filter((edge) => keep.has(edge.from) || keep.has(edge.to))
    .slice(0, 60)
    .map(
      (edge) =>
        `${snapshot.nodes[edge.from]?.name ?? edge.from} -[${edge.kind}]-> ${snapshot.nodes[edge.to]?.name ?? edge.to}`,
    );
  return [
    `ARCHITECTURE FACTS matching "${query}" (${matched.length} matched):`,
    ...lines,
    ...(relations.length ? ["RELATIONS", ...relations] : []),
  ].join("\n");
}

function toolResult(
  text: string,
  isError = false,
): { content: [{ type: "text"; text: string }]; isError?: boolean } {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

export type EkoModule = typeof import("@eko-ai/eko");

export interface EkoMcpTool {
  /** Namespaced tool name: `mcp__server__tool`. */
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  call: (args: Record<string, unknown>) => Promise<string>;
}

/**
 * Tools a read-only Q&A run may use. Everything else — write_file,
 * apply_patch, delete_file, run_shell, run_checks, todo_write, web fetch/
 * search, and every MCP tool (whose write behavior Jin cannot know) — is
 * not offered to the model at all, and the tool wrapper refuses it again
 * if it somehow gets constructed.
 */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "architecture",
  "lsp_symbols",
  "lsp_diagnostics",
  "search_code",
  "read_file",
  "grep",
  "glob",
  "view_image",
]);

export function isReadOnlyToolAllowed(name: string): boolean {
  return READ_ONLY_TOOL_NAMES.has(name);
}

export interface EkoCoderInput {
  root: string;
  provider: ProviderConfig;
  system: string;
  task: string;
  temperature: number;
  maxTokens: number;
  signal: AbortSignal;
  snapshot: ArchSnapshot;
  /** Approved intent being implemented; null for read-only Q&A (a pending
   * proposal's intent may be passed as context, never as approval). */
  intent: Intent | null;
  ops: ArchOp[];
  /**
   * Read-only Q&A run: only READ_ONLY_TOOL_NAMES are offered, MCP tools and
   * project hooks (shell commands) never run, the write scope is forced
   * empty whatever the caller passed, seed edits are ignored, and a plain
   * text answer is a complete run (no "stage something" continuation).
   */
  readOnly?: boolean;
  /**
   * Exact write whitelist for this run: the same scope the session enforces
   * when committing the staged edits (the full implementationScopePaths set
   * for a single worker, or the worker's implementationTaskPaths set when
   * tasks are split). It is injected into the task and enforced immediately
   * by write_file / apply_patch / delete_file. Omit only for legacy callers
   * with no scope to enforce; an empty list denies every write.
   */
  allowedPaths?: readonly string[];
  /**
   * Edits retained from a previous failed attempt, seeded into the staging
   * area before the run so the agent fixes them in place. They are returned
   * in the result edits even if untouched; the empty-staging continuation
   * keys off staging calls made during this run, not the seed.
   */
  initialEdits?: readonly StagedEdit[];
  reusePlan: ReusePlan | null;
  searchCode: (query: string, limit?: number) => ReuseCandidate[] | Promise<ReuseCandidate[]>;
  /** LSP symbol lookup for the `lsp_symbols` tool. Returns symbols filtered by path and optional name query. */
  lspSymbols?: (
    path: string,
    query: string,
    limit: number,
  ) => Array<{ name: string; kind: string; line?: number; detail: string }>;
  /**
   * Semantic rename for the `lsp_rename` tool (item 6). The session runs
   * the language server against `root` (the isolated workspace) and
   * returns full new contents; the tool stages them atomically inside
   * the approved scope, so the rename rides the normal review flow.
   * `loadContent` reads the staged view, never raw disk alone.
   */
  lspRename?: (input: {
    root: string;
    path: string;
    line: number;
    character: number;
    newName: string;
    contextFiles: string[];
    loadContent: (path: string) => string | null;
  }) => Promise<{
    oldName: string | null;
    editCount: number;
    contents: Array<{ path: string; content: string }>;
  }>;
  /** LSP diagnostics lookup for the `lsp_diagnostics` tool. */
  lspDiagnostics?: (
    path?: string,
    severity?: "error" | "warning" | "info",
    limit?: number,
  ) => Array<{
    path: string;
    line: number;
    character: number;
    severity: string;
    message: string;
    source: string;
  }>;
  /** MCP tools exposed to the agent, in addition to Jin's built-ins. */
  mcpTools?: readonly EkoMcpTool[];
  /** Optional configured search endpoint for the web_search tool. */
  webSearch?: { endpoint?: string; apiKey?: string | null };
  /** Images the user attached, forwarded to the implementation model via the OpenAI layer. */
  images?: readonly import("./provider").ImageAttachment[];
  /** Compress shell tool output through the RTK proxy when enabled in settings. */
  rtk?: boolean;
  /**
   * Restricted execution for run_shell/run_checks (settings agent.sandbox):
   * env whitelist, best-effort network isolation, and write-scope detection
   * against allowedPaths — a shell write outside the whitelist is reported
   * as a tool error, closing the shell bypass around staged edits.
   */
  sandbox?: boolean;
  /** Tool-step budget for this worker (settings agent.maxSteps; default 32). */
  maxSteps?: number;
  /** Per-command timeout seconds (settings agent.commandTimeoutSeconds; default 120). */
  commandTimeoutSeconds?: number;
  /**
   * Scan manifest + known files for test-impact selection in
   * run_checks (audit M6: without them selection relied on naming
   * convention alone). Session wiring: pass scanResult.manifest and
   * scanResult.files paths, as the formal pipeline does. When absent,
   * run_checks falls back to .jin/cache/scan-manifest.json under root.
   */
  scanManifest?: Readonly<Record<string, { imports: readonly string[] }>>;
  knownFiles?: readonly string[];
  onProgress?: (message: string) => void;
  /** Tool-step progress within the 32-step budget (resets on continuation). */
  onStep?: (step: number, total: number) => void;
  /** Provider Retry-After wait (capped) so the UI can announce it. */
  onRetryWait?: import("./provider").CompletionOptions["onRetryWait"];
  /** Cumulative assistant text from Eko, forwarded as a transient chat stream. */
  onText?: (text: string, done: boolean) => void;
  /** Cumulative thinking text from reasoning models, forwarded separately. */
  onThinking?: (text: string, done: boolean) => void;
  /** Worker lane label echoed on activity entries so parallel workers' tool cards never mix. */
  worker?: string;
  /**
   * One visible tool call / result / error observation. `detail` keeps the
   * legacy one-line preview; phase + full params/result feed the structured
   * tool-event cards (redaction/capping happen in chat/tool-events).
   */
  onActivity?: (entry: ToolActivityInput) => void;
  /** Todo list snapshot, emitted whenever the agent rewrites it. */
  onTodos?: (summary: string, list: string) => void;
  /**
   * Per-LLM-call token telemetry from Eko's stream finish events,
   * including prompt-cache subsets when Eko/the gateway reports them
   * (M9: implement calls used to contribute prompt tokens to the cache
   * hit-rate denominator with no possible numerator).
   */
  onUsage?: (usage: {
    promptTokens: number;
    completionTokens: number;
    cachedPromptTokens?: number;
    cacheWriteTokens?: number;
  }) => void;
  /**
   * Incremental staged snapshot after every write/delete (item 12).
   * Fires synchronously inside the staging tool call; the caller
   * persists it so an abort retains partial work.
   */
  onStagedSnapshot?: (edits: StagedEdit[]) => void;
  /** Snapshot persistence failure (M18): surface, never swallow. */
  onStagedSnapshotError?: (message: string) => void;
}

export interface EkoCoderResult {
  edits: StagedEdit[];
  summary: string;
  notes: string[];
  warnings: string[];
  todos: string[];
}

export interface EkoCoderDeps {
  load?: () => Promise<EkoModule>;
}

/**
 * Wrap a fetch so the first OpenAI `user` message in every request carries the
 * attached images as `image_url` parts. Eko drives its LLM through the OpenAI
 * protocol, so this is how vision reaches the implementation model without
 * touching Eko's internal message plumbing.
 */
export function withImageFetch(
  base: typeof fetch,
  images: readonly import("./provider").ImageAttachment[],
): typeof fetch {
  if (images.length === 0) return base;
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    let body = init?.body;
    if (body && typeof body === "string") {
      try {
        const parsed = JSON.parse(body) as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        const user = Array.isArray(parsed.messages)
          ? parsed.messages.find((message) => message.role === "user")
          : undefined;
        if (user && typeof user.content === "string") {
          user.content = [
            ...(user.content ? [{ type: "text", text: user.content }] : []),
            ...images.map((image) => ({
              type: "image_url",
              image_url: { url: image.dataUrl },
            })),
          ];
        }
        body = JSON.stringify(parsed);
      } catch {
        // Leave the body untouched if it is not the expected shape.
      }
    }
    return base(input, body !== undefined ? { ...init, body } : init);
  }) as typeof fetch;
}

/** Normalize an Eko finish-event usage, preserving cache subsets (M9). */
export function ekoUsageOf(usage: unknown): {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
  cacheWriteTokens?: number;
} | null {
  if (typeof usage !== "object" || usage === null) return null;
  const record = usage as Record<string, unknown>;
  const num = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const details =
    typeof record.promptTokensDetails === "object" && record.promptTokensDetails !== null
      ? (record.promptTokensDetails as Record<string, unknown>)
      : typeof record.prompt_tokens_details === "object" && record.prompt_tokens_details !== null
        ? (record.prompt_tokens_details as Record<string, unknown>)
        : {};
  const cached = num(
    record.cachedPromptTokens ??
      record.cached_tokens ??
      record.cacheReadInputTokens ??
      record.cache_read_input_tokens ??
      record.prompt_cache_hit_tokens ??
      details.cachedTokens ??
      details.cached_tokens,
  );
  const cacheWrite = num(
    record.cacheWriteTokens ??
      record.cacheCreationInputTokens ??
      record.cache_creation_input_tokens,
  );
  const promptTokens = num(record.promptTokens ?? record.prompt_tokens ?? record.inputTokens);
  return {
    promptTokens,
    completionTokens: num(
      record.completionTokens ?? record.completion_tokens ?? record.outputTokens,
    ),
    ...(cached > 0 ? { cachedPromptTokens: Math.min(cached, promptTokens || cached) } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

export function ekoLlmConfig(input: EkoCoderInput): {
  provider: "openai-compatible";
  model: string;
  apiKey: string;
  fetch: typeof fetch;
  config: { baseURL: string; temperature: number; maxOutputTokens: number };
} {
  let baseURL = input.provider.baseUrl.replace(/\/+$/, "");
  if (input.provider.kind === "anthropic") {
    // Eko speaks the OpenAI protocol; Anthropic exposes an OpenAI-compatible
    // layer at /v1/chat/completions (Bearer auth), so normalize the base URL.
    baseURL = baseURL.endsWith("/v1") ? baseURL : `${baseURL}/v1`;
  }
  if (input.provider.kind === "gemini") {
    // Google offers an OpenAI-compatible layer at /v1beta/openai/chat/completions.
    const root = baseURL
      .replace(/\/v1beta$/, "")
      .replace(/\/v1$/, "")
      .replace(/\/openai$/, "");
    baseURL = `${root}/v1beta/openai`;
  }
  return {
    provider: "openai-compatible",
    model: input.provider.model,
    apiKey: input.provider.apiKey || "jin-local",
    fetch: resilientProviderFetch,
    config: {
      baseURL,
      temperature: input.temperature,
      maxOutputTokens: input.maxTokens,
    },
  };
}

function toolArgsPreview(params: Record<string, unknown> | undefined): string {
  if (!params || typeof params !== "object") return "";
  if (typeof params.path === "string" && params.path) {
    return typeof params.cwd === "string" && params.cwd
      ? `${params.path} (in ${params.cwd})`
      : String(params.path);
  }
  if (typeof params.command === "string" && params.command) {
    return clip(params.command, 160);
  }
  if (typeof params.query === "string" && params.query) {
    return clip(params.query, 160);
  }
  return clip(JSON.stringify(params), 140);
}

/** Compact one-line preview of a tool result for the activity feed. */
function toolResultPreview(result: unknown): string {
  let text = "";
  if (typeof result === "string") text = result;
  else if (Array.isArray((result as { content?: unknown })?.content)) {
    text = ((result as { content: Array<{ text?: unknown }> }).content ?? [])
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("\n");
  } else if (result !== null && typeof result === "object") {
    text = JSON.stringify(result);
  }
  const trimmed = text.trim();
  if (!trimmed) return "(empty result)";
  return clip(trimmed, 220);
}

/**
 * Run one Eko 4.x agent loop against the approved architecture. Eko is loaded
 * lazily so a missing optional dependency cannot prevent Jin from starting.
 * The loop is deliberately bounded: 32 tool steps is enough for a focused
 * version and prevents a runaway model from burning tokens indefinitely.
 */
export async function runEkoCoder(
  input: EkoCoderInput,
  deps: EkoCoderDeps = {},
): Promise<EkoCoderResult> {
  if (input.signal.aborted) throw new Error("Implementation cancelled");
  const load = deps.load ?? (() => import("@eko-ai/eko"));
  let module: EkoModule;
  try {
    module = await load();
  } catch (error) {
    throw new Error(
      `Eko runtime is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const readOnly = input.readOnly === true;
  // Read-only forces an empty write scope: even if a write tool were
  // constructed, staging any path is refused by the workspace itself.
  const allowedPaths = readOnly
    ? new Set<string>()
    : input.allowedPaths === undefined
      ? null
      : normalizeScopePaths(input.allowedPaths);
  const workspace = new StagedWorkspace(
    input.root,
    MAX_STAGED_BYTES,
    allowedPaths ?? undefined,
    readOnly ? undefined : input.onStagedSnapshot,
    readOnly ? undefined : input.onStagedSnapshotError,
  );
  if (!readOnly && input.initialEdits?.length) workspace.seed(input.initialEdits);
  // Tell the model the exact whitelist up front (same set the tools enforce
  // and the session re-checks at commit time) so it plans inside the scope
  // instead of inventing helper files that get the whole batch rejected.
  const taskWithScope =
    allowedPaths && !readOnly
      ? `${input.task}\n\n${formatApprovedWriteScope(allowedPaths)}`
      : input.task;
  const scopeNote = allowedPaths
    ? " Only paths listed in the task's APPROVED WRITE SCOPE block are accepted; any other path is rejected immediately with the approved list."
    : "";
  const warnings: string[] = [];
  // Write-tool failures from this run, kept so an empty result can explain
  // itself (and feed the continuation prompt) instead of surfacing as a
  // generic "no changes" error.
  const writeErrors: string[] = [];
  const todos = new TodoList();
  const architecture = architectureSummary(input.snapshot, input.intent);
  const reuse = input.reusePlan
    ? JSON.stringify(input.reusePlan, null, 2)
    : "No ReusePlan was built for this version.";

  /**
   * Wrap a tool so configured `.jin/hooks.json` rules run around it. Pre-tool
   * hooks can veto the call; post-tool hooks are audit-only.
   */
  const builtins: import("@eko-ai/eko").Tool[] = [
    {
      name: "grep",
      description:
        "TIER 5 LAST RESORT text search — do NOT start here. architecture(query), lsp_symbols and search_code must be tried first; grep is only for exact strings/imports they cannot answer. Requires a why argument stating what tiers 1-4 failed to answer, and must be scoped with path or glob.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "JavaScript regular expression." },
          path: {
            type: "string",
            description: "Optional project-relative sub-directory to search.",
          },
          glob: { type: "string", description: "Optional file filter, e.g. *.ts or src/**/*.tsx." },
          ignoreCase: { type: "boolean", description: "Case-insensitive search." },
          limit: { type: "number", description: "Maximum matches, 1-500 (default 80)." },
          why: {
            type: "string",
            description:
              "REQUIRED: what architecture/LSP/search_code failed to answer that forces text search.",
          },
        },
        required: ["pattern", "why"],
      },
      supportParallelCalls: true,
      execute: async (args) => {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        if (!pattern) return toolResult("Error: pattern is required", true);
        if (typeof args.why !== "string" || args.why.trim().length < 8) {
          return toolResult(
            "Error: grep requires a why argument stating what architecture/LSP/search_code failed to answer. Query architecture (name/file/symbol) and lsp_symbols first; only then grep, scoped, with why.",
            true,
          );
        }
        if (typeof args.path !== "string" && typeof args.glob !== "string") {
          return toolResult(
            "Error: unscoped grep is not allowed. Query architecture (name/file/symbol), lsp_symbols, or search_code first; if text search is still needed, scope grep with path or glob.",
            true,
          );
        }
        try {
          const result = grepFiles(input.root, pattern, {
            path: typeof args.path === "string" ? args.path : undefined,
            glob: typeof args.glob === "string" ? args.glob : undefined,
            ignoreCase: args.ignoreCase === true,
            limit: typeof args.limit === "number" ? args.limit : undefined,
            signal: input.signal,
          });
          if (result.hits.length === 0) {
            return toolResult(`No matches in ${result.filesScanned} files.`);
          }
          const body = result.hits.map((hit) => `${hit.path}:${hit.line}: ${hit.text}`).join("\n");
          return toolResult(`${body}${result.truncated ? "\n… [results truncated]" : ""}`);
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "lsp_symbols",
      description:
        "TIER 2 PRIMARY lookup: language-server symbol index for a file (names, kinds, exact line numbers). This — not read_file/grep — answers what a file defines and where a symbol lives. Call after architecture(query) names the file, before any read_file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path." },
          query: {
            type: "string",
            description:
              "Optional symbol name substring to filter results. Empty returns all symbols.",
          },
          limit: {
            type: "number",
            description: "Maximum symbols to return, 1-100 (default 40).",
          },
        },
        required: ["path"],
      },
      supportParallelCalls: true,
      execute: async (args) => {
        const path = typeof args.path === "string" ? args.path : "";
        if (!path) return toolResult("Error: path is required", true);
        const query = typeof args.query === "string" ? args.query : "";
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(100, Math.trunc(args.limit)))
            : 40;
        try {
          const symbols = input.lspSymbols?.(path, query, limit) ?? [];
          if (symbols.length === 0) {
            return toolResult(
              `No LSP symbols found for ${path}${query ? ` matching "${query}"` : ""}. Architecture facts may still map this file; only then use ranged read_file.`,
            );
          }
          const lines = symbols.map(
            (s) => `${s.kind} ${s.name}${s.line !== undefined ? ` (line ${s.line})` : ""}`,
          );
          return toolResult(
            `${lines.join("\n")}\n(${symbols.length} symbol${symbols.length === 1 ? "" : "s"} in ${path})`,
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "lsp_diagnostics",
      description:
        "TIER 2 PRIMARY check: language-server diagnostics (errors/warnings with locations) for specific files. Use before run_checks/full typecheck and instead of reading a file to find what is broken.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Project-relative file path. Omit to list all files with diagnostics.",
          },
          severity: {
            type: "string",
            enum: ["error", "warning", "info"],
            description: "Optional severity filter. Defaults to all.",
          },
          limit: {
            type: "number",
            description: "Maximum diagnostics to return, 1-50 (default 30).",
          },
        },
      },
      supportParallelCalls: true,
      execute: async (args) => {
        const path = typeof args.path === "string" ? args.path : undefined;
        const severity =
          typeof args.severity === "string" && ["error", "warning", "info"].includes(args.severity)
            ? (args.severity as "error" | "warning" | "info")
            : undefined;
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(50, Math.trunc(args.limit)))
            : 30;
        try {
          const diags = input.lspDiagnostics?.(path, severity, limit) ?? [];
          if (diags.length === 0) {
            return toolResult(
              `No ${severity ?? ""} diagnostics found${path ? ` for ${path}` : ""}.`,
            );
          }
          const lines = diags.map(
            (d) =>
              `${d.path}:${d.line}:${d.character} [${d.severity}]${d.source ? ` ${d.source}:` : ""} ${d.message}`,
          );
          return toolResult(lines.join("\n"));
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "lsp_rename",
      description:
        "Semantic symbol rename via the language server: renames every reference across files and stages the result for review (nothing touches disk until approval). Use this instead of search-and-replace for any symbol rename. All touched files must be inside the approved write scope or the whole rename is refused unstaged.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file defining/using the symbol." },
          line: { type: "number", description: "1-based line of the symbol (from lsp_symbols)." },
          character: {
            type: "number",
            description: "1-based character of the symbol on that line.",
          },
          newName: { type: "string", description: "New symbol name (identifier)." },
        },
        required: ["path", "line", "character", "newName"],
      },
      execute: async (args) => {
        const path = typeof args.path === "string" ? args.path : "";
        const line = typeof args.line === "number" ? Math.trunc(args.line) : 0;
        const character = typeof args.character === "number" ? Math.trunc(args.character) : 0;
        const newName = typeof args.newName === "string" ? args.newName.trim() : "";
        if (!path || line < 1 || character < 1 || !newName) {
          return toolResult("Error: path, line, character and newName are required", true);
        }
        if (!input.lspRename) {
          return toolResult(
            "Error: no language server is available for semantic rename in this run; do not fall back to text replace without telling the user.",
            true,
          );
        }
        try {
          const contextFiles = [
            ...new Set([...(input.allowedPaths ?? []), ...workspace.stagedPaths]),
          ].slice(0, 80);
          const plan = await input.lspRename({
            root: input.root,
            path,
            line,
            character,
            newName,
            contextFiles,
            loadContent: (candidate) => {
              try {
                return workspace.read(candidate);
              } catch {
                return null;
              }
            },
          });
          if (plan.contents.length === 0) {
            return toolResult("Error: language server returned no rename edits.", true);
          }
          const staged = workspace.stageWritesAtomic(plan.contents);
          writeErrors.length = 0;
          return toolResult(
            `Renamed ${plan.oldName ?? "symbol"} -> ${newName}: ${plan.editCount} edit(s) staged across ${staged.length} file(s) for review: ${staged.join(", ")}. Nothing is on disk until the run is approved.`,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          writeErrors.push(`lsp_rename ${path}: ${message}`);
          return toolResult(`Error: ${message}`, true);
        }
      },
    },
    {
      name: "glob",
      description:
        "TIER 5 LAST RESORT file discovery — do NOT start here. Architecture facts and the approved scope already name the files; glob only when a file is genuinely unmapped, narrow pattern, with a why stating what architecture failed to map.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern, e.g. src/**/*.ts." },
          limit: { type: "number", description: "Maximum paths, 1-1000 (default 200)." },
          why: {
            type: "string",
            description: "REQUIRED: what architecture facts failed to map that forces glob.",
          },
        },
        required: ["pattern", "why"],
      },
      supportParallelCalls: true,
      execute: async (args) => {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        if (!pattern) return toolResult("Error: pattern is required", true);
        if (typeof args.why !== "string" || args.why.trim().length < 8) {
          return toolResult(
            "Error: glob requires a why argument stating what architecture facts failed to map. Query architecture first; only then glob, narrow, with why.",
            true,
          );
        }
        const result = globFiles(
          input.root,
          pattern,
          typeof args.limit === "number" ? args.limit : 200,
        );
        if (result.paths.length === 0) return toolResult("No files matched.");
        return toolResult(`${result.paths.join("\n")}${result.truncated ? "\n… [truncated]" : ""}`);
      },
    },
    {
      name: "todo_write",
      description:
        "Create or replace the task list for this implementation. Rewrite the whole list each call: mark exactly one item in_progress, completed items stay completed. Use it for any multi-step task so the user sees progress.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            description: "Full list, in order.",
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "Short imperative task." },
                status: { type: "string", enum: ["pending", "in_progress", "completed"] },
              },
              required: ["content", "status"],
            },
          },
        },
        required: ["todos"],
      },
      execute: async (args) => {
        const text = todos.write(args.todos);
        input.onTodos?.(todos.summary(), text);
        input.onProgress?.(`todo: ${todos.summary()}`);
        return toolResult(text);
      },
    },
    {
      name: "todo_read",
      description: "Read the current task list.",
      parameters: { type: "object", properties: {} },
      supportParallelCalls: true,
      execute: async () => toolResult(todos.read()),
    },
    {
      name: "fetch_url",
      description:
        "Fetch a public http(s) page and return readable text (HTML stripped). Use to read documentation, changelogs or API references. Private and local addresses are rejected.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Absolute http(s) URL." },
          maxChars: { type: "number", description: "Maximum characters to return (500-60000)." },
        },
        required: ["url"],
      },
      execute: async (args) => {
        const url = typeof args.url === "string" ? args.url : "";
        if (!url) return toolResult("Error: url is required", true);
        try {
          const page = await fetchPage(url, {
            maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
            signal: input.signal,
          });
          const title = page.title ? `# ${page.title}\n\n` : "";
          return toolResult(`${title}${page.text}${page.truncated ? "\n… [truncated]" : ""}`);
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "web_search",
      description:
        "Search the web through the endpoint configured in Settings → Provider. Returns titles, URLs and snippets; follow up with fetch_url for details.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query." },
          limit: { type: "number", description: "Maximum results, 1-20 (default 6)." },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query.trim()) return toolResult("Error: query is required", true);
        try {
          const hits = await searchWeb(query, {
            endpoint: input.webSearch?.endpoint,
            apiKey: input.webSearch?.apiKey,
            limit: typeof args.limit === "number" ? args.limit : undefined,
            signal: input.signal,
          });
          if (hits.length === 0) return toolResult("No results.");
          return toolResult(
            hits
              .map(
                (hit) =>
                  `${hit.title}\n${hit.url}${hit.snippet ? `\n${clip(hit.snippet, 400)}` : ""}`,
              )
              .join("\n\n"),
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "read_file",
      description:
        "TIER 4 exact-lines read — never for exploration or to learn a file's structure (architecture + lsp_symbols answer that). Only after tiers 1-2 located the symbol, always with startLine/endLine around its line; whole-file reads are capped and count as a hierarchy violation.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path." },
          startLine: { type: "number", description: "1-based first line (use with endLine)." },
          endLine: { type: "number", description: "1-based last line, inclusive." },
        },
        required: ["path"],
      },
      supportParallelCalls: true,
      async execute(args) {
        const path = typeof args.path === "string" ? args.path : "";
        if (!path) return toolResult("Error: path is required", true);
        try {
          const content = workspace.read(path);
          const lines = content.split("\n");
          const start =
            typeof args.startLine === "number" ? Math.max(1, Math.trunc(args.startLine)) : null;
          const end =
            typeof args.endLine === "number" ? Math.max(1, Math.trunc(args.endLine)) : null;
          if (start !== null || end !== null) {
            const from = start ?? 1;
            const to = Math.min(lines.length, end ?? from + 199);
            return toolResult(
              lines
                .slice(from - 1, to)
                .map((line, index) => `${from + index}: ${line}`)
                .join("\n") + `\n(${path} lines ${from}-${to} of ${lines.length})`,
            );
          }
          const WHOLE_READ_CAP = 400;
          if (lines.length > WHOLE_READ_CAP) {
            return toolResult(
              lines.slice(0, WHOLE_READ_CAP).join("\n") +
                `\n… [${path} has ${lines.length} lines; whole read capped at ${WHOLE_READ_CAP}. Use lsp_symbols to locate the symbol, then read_file with startLine/endLine.]`,
            );
          }
          return toolResult(content);
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "write_file",
      description: `Stage a complete file (not a diff). Nothing touches disk until the run finishes and the approval-bound writer applies the staged edits.${scopeNote}`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path." },
          content: { type: "string", description: "Complete new file content." },
        },
        required: ["path", "content"],
      },
      async execute(args) {
        const path = typeof args.path === "string" ? args.path : "";
        const content = typeof args.content === "string" ? args.content : "";
        if (!path) return toolResult("Error: path is required", true);
        try {
          const staged = workspace.stageWrite(path, content);
          return toolResult(`Staged ${staged.path} (${staged.bytes} bytes).`);
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "apply_patch",
      description: `Stage a unified diff for one or more existing files. Standard ---/+++ headers select the paths; with hunk-only patches pass path. Nothing touches disk until the run finishes.${scopeNote}`,
      parameters: {
        type: "object",
        properties: {
          patch: {
            type: "string",
            description:
              "Unified diff. Existing files use --- a/file and +++ b/file; new files use --- /dev/null; deletes use +++ /dev/null.",
          },
          path: {
            type: "string",
            description:
              "Optional project-relative target for a single-file patch that has no ---/+++ headers.",
          },
        },
        required: ["patch"],
      },
      async execute(args) {
        const patch = typeof args.patch === "string" ? args.patch : "";
        const path = typeof args.path === "string" ? args.path : "";
        if (!patch.trim()) return toolResult("Error: patch is required", true);
        try {
          const staged = workspace.stagePatch(patch, path || undefined);
          return toolResult(
            staged
              .map(
                (file) =>
                  `Staged ${file.isDelete ? "deletion of" : file.isNew ? "new file" : "patch to"} ${file.path}.`,
              )
              .join("\n"),
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "run_shell",
      description:
        `Run one bounded shell command inside the project (timeout ${input.commandTimeoutSeconds ?? 120}s from settings, 32 KB output). Use ONLY for tests/builds/checks — never for code lookup (cat/head/tail/grep/rg/find are rejected; use architecture/LSP/ranged read_file). ls/echo for verifying output are fine. Absolute paths, home shortcuts and destructive commands are rejected; every call is audited.` +
        (input.sandbox
          ? " Sandbox mode is ON: the environment is whitelisted (secret-looking variables are stripped), HOME/TMPDIR point inside the workspace, network access is blocked where the platform supports it (the result reports the isolation level achieved), and any file the command writes outside the approved paths is detected and reported as an error — use write_file/apply_patch for edits, not shell redirection."
          : ""),
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Single-line command." },
          cwd: {
            type: "string",
            description:
              "Optional project-relative working directory; defaults to the project root.",
          },
          timeoutMs: {
            type: "number",
            description: "Timeout in milliseconds, clamped to the settings command timeout.",
          },
        },
        required: ["command"],
      },
      async execute(args) {
        const command = typeof args.command === "string" ? args.command : "";
        const cwd = typeof args.cwd === "string" ? args.cwd : "";
        const capMs = (input.commandTimeoutSeconds ?? 120) * 1000;
        const timeoutMs =
          typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
            ? Math.min(args.timeoutMs, capMs)
            : capMs;
        if (!command.trim()) return toolResult("Error: command is required", true);
        const lookupError = shellLookupError(command);
        if (lookupError) return toolResult(lookupError, true);
        try {
          // Materialize staged edits so tests/builds judge the new code.
          const result = await workspace.withMaterialized(() =>
            runShell({
              root: input.root,
              command,
              cwd: cwd || undefined,
              timeoutMs,
              signal: input.signal,
              rtk: input.rtk,
              ...(input.sandbox ? { sandbox: { allowedPaths: input.allowedPaths ?? [] } } : {}),
            }),
          );
          const writeViolation = (result.sandbox?.writeViolations.length ?? 0) > 0;
          const head = command.trim().split(/\s+/)[0] ?? "";
          const notFound =
            result.exitCode === 127 || /not found|No such file or directory/i.test(result.stderr);
          const installHint = notFound ? toolchainInstallHint(head) : null;
          return toolResult(
            shellResultText(result) +
              (installHint
                ? `\nSTOP: ${installHint} Do not retry this command or work around it; finish now and tell the user to install it, then Continue resumes the task.`
                : ""),
            writeViolation || (result.exitCode !== 0 && !result.timedOut) ? true : false,
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "delete_file",
      description: `Stage deletion of a project file. Applied only after the run completes.${scopeNote}`,
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Project-relative file path." } },
        required: ["path"],
      },
      async execute(args) {
        const path = typeof args.path === "string" ? args.path : "";
        if (!path) return toolResult("Error: path is required", true);
        try {
          const staged = workspace.stageDelete(path);
          return toolResult(
            staged.existed
              ? `Staged deletion of ${staged.path}.`
              : `Staged deletion of ${staged.path} (file did not exist).`,
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "search_code",
      description:
        "TIER 3 reuse search: existing implementations to reuse, after architecture(query) and lsp_symbols. Answers how something is already done; not a substitute for tier 1-2 ownership/symbol facts, and still ahead of read_file/grep.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What behavior or symbol to look for." },
          limit: { type: "number", description: "Maximum results, 1-20." },
        },
        required: ["query"],
      },
      supportParallelCalls: true,
      async execute(args) {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query.trim()) return toolResult("Error: query is required", true);
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(20, Math.trunc(args.limit)))
            : 8;
        try {
          const results = await input.searchCode(query, limit);
          if (results.length === 0) return toolResult("No existing implementation matched.");
          return toolResult(
            results
              .map(
                (result) =>
                  `${result.path} | ${result.symbol || "-"} | score ${result.score}\n${clip(result.snippet, 700)}`,
              )
              .join("\n\n"),
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "run_checks",
      description:
        "Run the project's own typecheck/lint/test/build scripts (in a monorepo, for each package your staged edits touch, including its build gate) and report each result with its failing output. Call it to verify your implementation before finishing; fix any failing check.",
      parameters: { type: "object", properties: {} },
      async execute() {
        try {
          // Materialize staged edits so checks judge the new code, then
          // restore the pre-edit disk state for the session's baselines.
          const checks = await workspace.withMaterialized(() =>
            runProjectChecks(input.root, input.signal, undefined, {
              sandbox: input.sandbox === true,
              // Same affected-package selection as the session pipeline,
              // keyed off the edits staged so far in this run.
              changedFiles: workspace.stagedPaths,
              // M6: same manifest-backed selection as the pipeline;
              // fall back to the on-disk scan cache when the session
              // did not pass one in.
              scanManifest:
                input.scanManifest ?? readScanManifest(join(input.root, ".jin", "cache")),
              knownFiles:
                input.knownFiles ??
                Object.keys(
                  input.scanManifest ?? readScanManifest(join(input.root, ".jin", "cache")),
                ),
              timeoutMs: Math.max(input.commandTimeoutSeconds ?? 120, 180) * 1000,
            }),
          );
          if (checks.length === 0) return toolResult("No project checks to run.");
          const lines = checks.map((check) => {
            const detail = check.detail.slice(0, 2_000);
            return `[${check.status.toUpperCase()}] ${check.name}${detail ? `:\n${detail}` : ""}`;
          });
          const failed = checks.filter((check) => check.status === "fail").length;
          const passed = checks.filter((check) => check.status === "pass").length;
          return toolResult(
            `${passed}/${checks.length} checks passed (${failed} failed, ${checks.length - passed - failed} skipped — skips are not passes).\n\n${lines.join("\n\n")}`,
            failed > 0,
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "view_image",
      description:
        "Load an image file (png/jpg/gif/webp) from the project and return it to the model as a data URL so it can be seen when the provider supports vision. Returns the data URL plus dimensions and byte size. Non-vision models will simply not perceive it.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative image file path." },
        },
        required: ["path"],
      },
      supportParallelCalls: true,
      async execute(args) {
        const path = typeof args.path === "string" ? args.path : "";
        if (!path) return toolResult("Error: path is required", true);
        try {
          const relative = normalizeProjectPath(path);
          const absolute = resolve(input.root, relative);
          if (!existsSync(absolute)) return toolResult(`No such image: ${path}`, true);
          const stat = statSync(absolute);
          if (!stat.isFile()) return toolResult(`${path} is not a file`, true);
          if (stat.size > 4 * 1024 * 1024) return toolResult("Image is larger than 4 MB", true);
          const mime =
            (
              {
                png: "image/png",
                jpg: "image/jpeg",
                jpeg: "image/jpeg",
                gif: "image/gif",
                webp: "image/webp",
                bmp: "image/bmp",
              } as const
            )[absolute.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
          const base64 = readFileSync(absolute).toString("base64");
          return toolResult(
            [`Loaded ${path} (${stat.size} bytes, ${mime}).`, `data:${mime};base64,${base64}`].join(
              "\n",
            ),
          );
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    },
    {
      name: "architecture",
      description:
        "TIER 1 FIRST CALL for every lookup: approved L0/L1/facet graph — file ownership, module boundaries, responsibilities, parent/child structure, relations, symbol mapping, approved ops/scope. Always pass query (module name, file path, or symbol) first; omit query only for the full graph + intent + ops + ReusePlan. Lower-tier lookups are rejected until this or an LSP tool has been called.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Module name, file path, or symbol to match against architecture facts.",
          },
        },
      },
      supportParallelCalls: true,
      async execute(args) {
        const query = typeof args.query === "string" ? args.query : "";
        if (query.trim()) {
          return toolResult(architectureFactLookup(input.snapshot, input.intent, query));
        }
        return toolResult(
          [
            architecture,
            readOnly ? "PENDING PROPOSAL OPS (not approved, context only)" : "APPROVED OPS",
            JSON.stringify(input.ops, null, 2),
            "REUSEPLAN",
            reuse,
          ].join("\n\n"),
        );
      },
    },
  ];

  // MCP tools are never offered read-only: Jin cannot know whether a
  // server's tool writes, so the whole class stays out of Q&A runs.
  const mcpTools: import("@eko-ai/eko").Tool[] = (readOnly ? [] : (input.mcpTools ?? [])).map(
    (tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as import("@eko-ai/eko").Tool["parameters"],
      supportParallelCalls: true,
      execute: async (args: Record<string, unknown>) => {
        try {
          return toolResult(await tool.call(args));
        } catch (error) {
          return toolResult(
            `Error: ${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        }
      },
    }),
  );

  // Tool order is a priority signal to the model: architecture facts and
  // LSP first, reuse search next, scoped reads after that, grep/glob last.
  const TOOL_PRIORITY = [
    "architecture",
    "lsp_symbols",
    "lsp_diagnostics",
    "lsp_rename",
    "search_code",
    "todo_write",
    "todo_read",
    "read_file",
    "apply_patch",
    "write_file",
    "delete_file",
    "run_checks",
    "run_shell",
    "grep",
    "glob",
    "fetch_url",
    "web_search",
    "view_image",
  ];
  const visibleBuiltins = readOnly
    ? builtins.filter((tool) => isReadOnlyToolAllowed(tool.name))
    : builtins;
  const orderedBuiltins = [...visibleBuiltins].sort(
    (a, b) =>
      (TOOL_PRIORITY.indexOf(a.name) === -1 ? 99 : TOOL_PRIORITY.indexOf(a.name)) -
      (TOOL_PRIORITY.indexOf(b.name) === -1 ? 99 : TOOL_PRIORITY.indexOf(b.name)),
  );
  // Every tool runs the project's hooks; pre-tool hooks can veto a call.
  // Lookup gate state for this run: lower-tier lookups stay rejected until
  // architecture or an LSP tool has actually been called. One tier-1/2 call
  // unlocks the run (not per-file), so the cost is a single cheap query and
  // there is no loop: the rejection itself names the unlocking call.
  let consultedPrimaryLookup = false;
  const tools: import("@eko-ai/eko").Tool[] = [...orderedBuiltins, ...mcpTools].map((tool) => ({
    ...tool,
    execute: async (args: Record<string, unknown>) => {
      if (input.signal.aborted) return toolResult("Error: cancelled", true);
      const gateError = lookupGateError(tool.name, consultedPrimaryLookup);
      if (gateError) return toolResult(gateError, true);
      if (PRIMARY_LOOKUP_TOOLS.has(tool.name)) consultedPrimaryLookup = true;
      // Tool-layer guard, independent of the offer filter above: a write,
      // shell, or MCP tool constructed by any future path is refused here,
      // before hooks or the tool itself can run.
      if (readOnly && !isReadOnlyToolAllowed(tool.name)) {
        return toolResult(
          `Error: ${tool.name} is not available in read-only Q&A mode. Answer from architecture facts, LSP, search, and file reads; if the user wants a change, tell them to switch to Change request mode.`,
          true,
        );
      }
      // Hooks are user-configured shell commands; a read-only run executes
      // none of them (pre or post).
      const pre = readOnly
        ? { blocked: false, message: "", ran: [] as string[], warning: undefined }
        : await runHooks({
            root: input.root,
            event: "preToolUse",
            tool: tool.name,
            args,
            signal: input.signal,
          });
      if (pre.blocked) return toolResult(`Error: ${pre.message}`, true);
      if (input.signal.aborted) return toolResult("Error: cancelled", true);
      const result = await tool.execute?.(args, undefined as never, undefined as never);
      if (result === undefined) return toolResult("Error: tool produced no result", true);
      if (
        (tool.name === "write_file" ||
          tool.name === "apply_patch" ||
          tool.name === "delete_file") &&
        (result as { isError?: unknown }).isError
      ) {
        const text = ((result as { content?: Array<{ text?: unknown }> }).content ?? [])
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .join("\n")
          .trim();
        if (text && writeErrors.length < 8) writeErrors.push(`${tool.name}: ${clip(text, 300)}`);
      }
      // A cancelled run skips post hooks entirely: they are informational,
      // and serially waiting on them after Stop only delays teardown.
      if (input.signal.aborted || readOnly) return result;
      const post = await runHooks({
        root: input.root,
        event: "postToolUse",
        tool: tool.name,
        args,
        signal: input.signal,
      });
      if (post.warning) input.onProgress?.(post.warning);
      else if (post.ran.length > 0) input.onProgress?.(`hook: ${tool.name}`);
      return result;
    },
  }));

  const maxSteps = Math.max(1, Math.round(input.maxSteps ?? MAX_EKO_STEPS));
  const moduleConfig = module.config;
  // Set on every run: the step budget is a user setting now, and parallel
  // workers in one implementation share the same configured value.
  moduleConfig.maxReactNum = maxSteps;
  configuredEkoModules.add(module);
  const system = input.system;
  // Project hooks get a chance to prepare or veto the implementation.
  // Read-only Q&A runs no hooks at all (they are shell commands).
  if (!readOnly) {
    const beforeImplement = await runHooks({
      root: input.root,
      event: "beforeImplement",
      signal: input.signal,
      timeoutMs: 30_000,
    });
    if (beforeImplement.blocked) throw new Error(beforeImplement.message);
  }
  class JinAgent extends module.Agent {
    protected async extSysPrompt(): Promise<string> {
      return system;
    }
  }
  const runOnce = async (taskText: string): Promise<string> => {
    let stepCount = 0;
    input.onStep?.(0, maxSteps);
    const agent = new JinAgent({
      name: readOnly ? "jin_reader" : "jin_coder",
      description: readOnly
        ? "Answers questions about the project with read-only tools. It never writes files, runs shell commands, or edits the ledger."
        : "Implements one approved Jin architecture version by staging complete source files. It never commits and never edits the ledger.",
      tools,
      planDescription: readOnly
        ? "Read-only question about the project."
        : "Implementation of an approved architecture diff.",
    });
    const taskId = `jin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const workflow = module.buildSimpleAgentWorkflow({
      taskId,
      name: readOnly ? "Answer read-only question" : "Implement approved architecture",
      agentName: readOnly ? "jin_reader" : "jin_coder",
      task: taskText,
    });
    const eko = new module.Eko({
      llms: {
        default: {
          ...ekoLlmConfig(input),
          fetch: withImageFetch(
            createResilientProviderFetch(input.onRetryWait),
            input.images ?? [],
          ),
        },
      },
      agents: [agent],
      callback: {
        async onMessage(message) {
          if (
            (message.type === "text" || message.type === "thinking") &&
            typeof message.text === "string"
          ) {
            if (message.type === "thinking") {
              input.onThinking?.(message.text, Boolean(message.streamDone));
            } else {
              input.onText?.(message.text, Boolean(message.streamDone));
            }
          } else if (message.type === "tool_use" && typeof message.toolName === "string") {
            stepCount = Math.min(maxSteps, stepCount + 1);
            input.onStep?.(stepCount, maxSteps);
            input.onProgress?.(`Eko: ${message.toolName}`);
            input.onActivity?.({
              tool: message.toolName,
              detail: toolArgsPreview(message.params),
              phase: "start",
              params: message.params,
              ...(input.worker ? { worker: input.worker } : {}),
            });
          } else if (message.type === "tool_result" && typeof message.toolName === "string") {
            input.onActivity?.({
              tool: message.toolName,
              detail: toolResultPreview(message.toolResult),
              isError: Boolean((message.toolResult as { isError?: unknown } | undefined)?.isError),
              phase: "result",
              result: message.toolResult,
              ...(input.worker ? { worker: input.worker } : {}),
            });
          } else if (message.type === "error") {
            const errorText =
              message.error instanceof Error ? message.error.message : String(message.error);
            input.onActivity?.({
              tool: "error",
              detail: clip(errorText, 220),
              isError: true,
              phase: "error",
              result: errorText,
              ...(input.worker ? { worker: input.worker } : {}),
            });
          } else if (message.type === "agent_start") {
            input.onProgress?.("Eko: agent started");
          } else if (message.type === "finish" && "usage" in message && message.usage) {
            const usage = ekoUsageOf(message.usage);
            if (usage) input.onUsage?.(usage);
          }
        },
      },
    });
    try {
      await eko.initContext(workflow, { datetime: new Date().toISOString() });
      const onAbort = (): void => {
        eko.abortTask(taskId, readOnly ? "Question cancelled" : "Implementation cancelled");
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (input.signal.aborted) throw new Error("Implementation cancelled");
        const result = await eko.execute(taskId);
        if (input.signal.aborted || result.stopReason === "abort") {
          throw new Error("Implementation cancelled");
        }
        if (!result.success) {
          throw new Error(`Eko failed: ${clip(result.result || "unknown error", 1200)}`);
        }
        return result.result;
      } finally {
        input.signal.removeEventListener("abort", onAbort);
      }
    } finally {
      try {
        eko.deleteTask(taskId);
      } catch {
        // Task cleanup is best effort.
      }
    }
  };

  // A run can end "successfully" with nothing staged: the model answers in
  // plain text instead of calling the staging tools, its write calls keep
  // failing and it gives up, or the 32-step budget is spent exploring a new
  // feature before any edit lands (Eko then returns the literal "Unfinished").
  // Failing the whole implementation at that point wastes the run, so give
  // the agent one continuation with the failure spelled out. The staged
  // workspace is shared, so partial progress from the first run is kept.
  let summary = await runOnce(taskWithScope);
  const unfinished = summary.trim() === "Unfinished";
  // A read-only answer is complete as text: never continue it for staging
  // nothing (that continuation exists to force implementation edits).
  if (!readOnly && !input.signal.aborted && (unfinished || workspace.touched === 0)) {
    warnings.push(
      unfinished
        ? "Eko exhausted its step budget before finishing; continuing once with a fresh budget."
        : workspace.toEdits().length > 0
          ? "Eko left the retained staged edits untouched; continuing once with explicit feedback."
          : "Eko completed without staging any file changes; continuing once with explicit feedback.",
    );
    input.onProgress?.("Eko: no staged changes yet, continuing");
    const feedback = [
      "CONTINUATION REQUIRED: the previous run ended without completing the implementation.",
      workspace.toEdits().length === 0
        ? "No file changes have been staged so far. Describing the change in text does not count; you must stage it with the write_file / apply_patch / delete_file tools."
        : workspace.touched === 0
          ? `The retained edits from the previous failed attempt (${workspace
              .toEdits()
              .map((edit) => edit.path)
              .join(
                ", ",
              )}) are seeded in your staging area but you did not change anything. Apply the fix the failure evidence calls for with the write_file / apply_patch / delete_file tools; describing it in text does not count.`
          : `Files staged so far: ${workspace
              .toEdits()
              .map((edit) => edit.path)
              .join(
                ", ",
              )}. Finish the remaining work; do not redo staged files unless they are wrong.`,
      writeErrors.length > 0
        ? `Write attempts that failed in the previous run (fix these instead of repeating them):\n${writeErrors.join("\n")}`
        : "",
      summary.trim() && !unfinished
        ? `Your previous summary was:\n${clip(summary.trim(), 1_000)}`
        : "",
      "Do not restart exploration from scratch. Go straight to staging the remaining edits, then run run_checks, then finish with a short summary.",
    ]
      .filter(Boolean)
      .join("\n\n");
    summary = await runOnce(`${taskWithScope}\n\n${feedback}`);
  }
  const edits = readOnly ? [] : workspace.toEdits();
  if (!readOnly && edits.length === 0) {
    warnings.push(
      writeErrors.length > 0
        ? `Eko staged no file changes. Write attempts failed with:\n${writeErrors.join("\n")}`
        : "Eko completed without staging any file changes.",
    );
  }
  return {
    edits,
    summary:
      summary.trim() ||
      (readOnly
        ? "No answer was produced."
        : `${edits.length} file${edits.length === 1 ? "" : "s"} staged.`),
    notes: [],
    warnings,
    todos: todos.read().startsWith("No todos") ? [] : todos.read().split("\n"),
  };
}
