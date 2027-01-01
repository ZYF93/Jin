# Jin

[简体中文](README.zh-CN.md)

**Review the intent, not the diff.**

Your coding agent just handed you an 800-line diff and a confident summary. The summary doesn't mention the two files it changed outside the task, the part it quietly skipped, or the decision it made for you. You merge it anyway — reading everything would take longer than writing it yourself.

Jin is an architecture-first coding agent for desktop, built to make that moment unnecessary. Other agents answer _"can it finish the job?"_ — Jin answers _"can it be trusted with production code?"_ Before a single line is written, Jin proposes the architecture change: which modules and symbols are touched, how big the impact is, and what "done" means. You approve that proposal — and only then does any code get written, inside the file whitelist you approved, checked against acceptance criteria before it lands.

[![Latest release](https://img.shields.io/github/v/release/ZYF93/Jin)](https://github.com/ZYF93/Jin/releases)
[![Build and release](https://github.com/ZYF93/Jin/actions/workflows/release.yml/badge.svg)](https://github.com/ZYF93/Jin/actions/workflows/release.yml)
[![License](https://img.shields.io/github/license/ZYF93/Jin)](LICENSE)

```text
Describe a change
        ↓
Jin scans your project into an architecture map (L0 modules → L1 files → facets)
        ↓
You review the proposed architecture change — intent, impact, acceptance criteria
        ↓  ← the only gate: nothing is written until you approve
Implementation runs inside the approved file whitelist, in an isolated workspace
        ↓
Tests / typecheck / lint run automatically → one bounded self-repair pass
        ↓
Architecture conformance check → versioned WAL record + Git checkpoint
        ↓
One-click undo, without moving HEAD
```

## Why architecture-first?

Most coding agents write code first and hand you a diff at the end. The bigger the change, the more you have to read before you can trust it — so the changes that matter most are exactly the ones you dare not approve.

Jin flips the order. You review **intent and impact**, not an 800-line diff:

- **No need to read every line.** Judging "should `resetAll` touch a.ts and b.ts?" is an order of magnitude faster than reading the diff.
- **No drift.** Implementation is restricted to the approved file whitelist. Edits that step out of scope are rejected at the tool layer — not by a prompt asking the model to behave.
- **No manual verification.** After writing, Jin runs your project's own test / typecheck / lint, feeds failures back for exactly one self-repair pass, and checks the result against the approved architecture.
- **Reversible.** Every turn is a versioned WAL entry with a Git checkpoint. Undo in one click, without touching `HEAD`.

## Highlights

- **Architecture you can see.** The scan produces an L0/L1 map plus method/field facets, refined by a semantic pass that follows your `AGENTS.md`. Review exact intents per module, file, and symbol before anything is written.
- **Review the change, field by field.** The review dialog opens with a node-changes section showing before→after diffs for every architecture node and edge, so the first thing you see is exactly what moves. Clicking a node on the canvas pops the same inspector: facet changes, intent, field diffs.
- **AGENTS.md, honored everywhere.** Project-root and global rule files are injected into scanning, planning, and every implementation worker — style, conventions, and language rules (e.g. "always reply in Chinese") reach generated intents and code, down to the symbol level.
- **Bounded edits.** Up to three disjoint tasks run as isolated sub-agents in separate workspaces. Concurrent edits to the same file are detected at integration instead of silently overwriting each other.
- **Verify, repair, conform.** Four gates, in order: your project's own checks (with one repair round) → deterministic assertions → standing constraints → independent LLM review of every acceptance criterion; the first three are deterministic hard failures the model cannot override, and assertion-only plans skip model review. Acceptance happens _before_ code lands, with architecture conformance checked after landing.
- **A ledger, not a black box.** Approved decisions live in `.jin/wal.jsonl` — a Git-friendly append-only log (ULID + hybrid logical clock + causal `parents` + canonical SHA-256), mergeable across branches with a Git merge driver. SQLite is only a disposable materialization; delete it and the WAL rebuilds it.
- **Implementation that knows the codebase.** The implementing agent follows a strict tool hierarchy — architecture facts and `lsp_symbols` / `lsp_diagnostics` first, reuse search next, ranged `read_file` only for exact patch lines, scoped grep/glob as last resort with a stated why. The tool layer enforces the order: lower-tier lookups are rejected until architecture or an LSP tool has been called in the run, and shell code-lookup commands (cat/grep/find/ls) are rejected outright.
- **Failure you can act on.** Implementation results and failures carry structured tool-call cards in chat: expand any call to see its arguments, result (diff/terminal output), duration and raw record; failures stay expanded with the original error. A failed run comes with a **Retry implementation** button — no re-describing the task, no guessing where it stopped.
- **Approved ≠ implemented, and Jin says so.** If implementation fails or never runs, the version is marked `pending_implementation` ("approved · awaiting implementation") instead of a blanket "approved". Open the project later — or hand the WAL to a teammate — and Jin surfaces those versions with **Continue implementation** and **Cancel this version** buttons; cancelling withdraws the architecture changes in the WAL without touching disk code, and implemented versions can be rolled back to their checkpoint.
- **Full LLM visibility.** Streaming thinking and tool-call status, expandable agent activity, and JSONL request/response logs you can open from Settings.
- **One-click undo.** Every turn is a versioned WAL entry with a Git checkpoint; the working tree is restored without moving `HEAD`, and the composer is refilled with your original message. Checkpoint hashes persist in `.jin/cache/checkpoints.json` (local only, newest 20, 30 days), so undo and rollback still work after restarting Jin or switching projects.
- **MCP, web, and images.** Connect MCP servers (tools, resources and prompts, remote OAuth with PKCE, health + reconnect), use built-in grep/glob/web-fetch/web-search tools, and paste screenshots for vision-capable models.
- **Workspace tools.** Import a GitHub issue/PR as a reviewable proposal (preview first, token in secure storage, imported text treated as untrusted), spin up git worktree tasks in a new window, check document health (DOCX/PDF/EPUB extraction, broken links, glossary, outline diff) and explainable architecture health (coupling, cycles, churn hotspots, version trend), and keep user-level constraints, confirmed preferences and a metadata-only cross-project index (code is never shared by default). The architecture graph is editable as a proposal — drag to reparent, connect to add a dependency — with node search, Mermaid/Markdown/PNG export and a version timeline. Rust and C/C++ scan alongside the other languages, and `lsp_rename` renames symbols semantically into staged review.
- **Read-only Q&A.** Flip the composer to **Read-only Q&A** to ask about the project — or about the proposal currently under review — without starting a change: the agent gets only read tools (architecture facts, LSP symbols/diagnostics, code search, file reads; no write/shell/MCP tools, no project hooks), produces no proposal and no WAL version, and the answer lands in chat history labelled with its mode. Attachments, `@file` references, queueing, and Stop work the same as change turns; queued messages keep the mode they were sent with.
- **Long-chat compaction.** CJK-aware token accounting; auto mode trims old turns locally first and only asks the model for a summary when needed.
- **Five provider protocols, one layer.** OpenAI Chat/Responses, Anthropic Messages, Google Gemini, and Ollama — with remote model discovery, a preset table as fallback, image/reasoning-effort/usage/SSE handling, and retry + circuit-breaker built in.

## How it compares

|                 | Core idea                             | Strength                                                     | Where Jin differs                                                   |
| --------------- | ------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| **Codex**       | Sandboxed execution + approval policy | Security model, stable patching                              | Jin adds an intent-level gate before any code                       |
| **OpenCode**    | Broad providers, tools, sessions      | Feature breadth                                              | Jin narrows context to symbol-level facts instead of the whole repo |
| **Claude Code** | Strong model + hooks/subagents        | Agentic capability                                           | Jin reviews **intent** not code; auto-verification loop is built in |
| **Jin**         | **Architecture gate first**           | Reviewable change + bounded edits + self-repair + versioning | Acceptance is moved up to the intent layer                          |

A full walkthrough of the differences is in [docs/overview.md](docs/overview.md).

## Who it's for — and who it's not for

**Jin fits when** the change is big enough that a diff is hard to trust: refactors, feature work across modules, and production code where a wrong edit is expensive. If you want to approve _what_ changes before _how_ it changes, this is the tool.

**Jin is not for** one-off scripts, demos, or quick prototypes — a small fix doesn't need a proposal round-trip. It's also honest about its current limits: there is no true OS sandbox yet — an opt-in restricted-execution mode (environment whitelist with secret-looking variables stripped, best-effort network isolation and outside-workspace write prevention via Linux `unshare` mount namespace/`bwrap` read-only binds and macOS `sandbox-exec` write whitelist, none on Windows (detection only there), and post-run in-workspace write-scope detection; reads stay unrestricted) is a first step on top of allowlist + audit, not full isolation, the acceptance judge is still a model, and it's a 0.3.x project. See [docs/overview.md](docs/overview.md) for the full picture.

## What Jin does

- Scans a project into an architecture map with **L0 modules** and **L1 files or components**. Document-first projects (proposals, standards, novels) use the same map: Markdown/text headings and links are structure, sections are facets. LSP servers add symbol facts and source navigation where available.
- Creates an intent for a request, including the responsibilities of the affected architecture nodes, and shows the proposed architecture change for review. Approval is required before implementation starts.
- Approval binds task acceptance criteria and writable file paths. Up to three tasks with disjoint file scopes run in isolated workspaces; integration detects concurrent edits to the same file instead of overwriting them.
- Before changes reach the project, Jin checks the approved file scope and independently reviews each acceptance criterion. Invalid patches or failed reviews leave project source files unchanged.
- Searches existing code for reuse before writing, then rescans and reports architecture drift after implementation. The implementing agent can query LSP symbols and diagnostics directly (`lsp_symbols` / `lsp_diagnostics`) instead of reading whole files.
- Tracks approved-but-not-yet-implemented versions explicitly: failures keep their full tool-call log and a retry button, and pending versions can be picked up later — including by a teammate who just pulled the WAL. The failed attempt's staged edits and failure evidence persist locally in `.jin/cache/retained.json`, so retry / acceptance-only re-run survive a restart or project switch; staging is discarded (with a notice) once the version is implemented, cancelled, or rolled back, after 30 days, or beyond the newest 20 retained versions, and oversized staging degrades to evidence-only with an explicit message instead of silently vanishing.
- Keeps the shared architecture history in `.jin/wal.jsonl`, so it can be reviewed and merged with normal Git workflows.
- Connects to OpenAI Chat/Responses, Anthropic Messages, Google Gemini, Ollama, and custom gateways. Model lists can be refreshed from the provider, a built-in preset table fills in context window and price, and a custom model ID can be entered if it is not listed. Optional web-search endpoint and per-provider custom request headers are supported.
- Follows `AGENTS.md`: a project-root file and a global file (editable in Settings → Safety & execution) are injected into the semantic scan, the planner, and every implementation worker. Facet-level intents are judged by the model and validated against LSP facts, so conventions and language rules reach the symbol level.
- Connects to MCP servers; their tools are exposed to the agent alongside Jin's built-in grep / glob / todo / web-fetch / web-search tools, and all tool calls pass through configurable hooks.
- Accepts images in chat (paste or attach) for vision-capable models, in both planning and implementation.
- Keeps long chats usable with automatic context compaction: a local trim mode needs no LLM, and auto mode only summarizes with the model when trimming cannot fit the budget.
- Settings are a full page with eight categories — Model & Provider, Safety & execution, Scan & budget, Tools & MCP, Git & identity, Appearance & language, Data & ledger, and the Constraint library — and every control applies immediately (no save button). Provider protocol/endpoint/model/key live under Model & Provider; the global `AGENTS.md` editor lives under Safety & execution.
- The Git page keeps Jin's planned/staged scope separate from your own uncommitted changes, shows commit history next to WAL versions, and never commits or pushes automatically — staging, committing, and remote operations (branch switching, fetch/pull/push) only happen when you click them. A plain folder can be initialized from the Git page; corrupt/ownership/missing-Git states are reported distinctly instead of as "not a repository".
- Verification goes beyond typecheck/test/lint: deterministic plan assertions and standing constraint rules (managed in Settings → Constraint library, stored in `.jin/constraints.json`; the model can only propose, you approve before a rule is enforced) run as code, invariants can be drafted into property tests — recognised kinds (round-trip/sorted/idempotent/unique/monotonic/non-negative/length-preserved) get auto-generated sampler + assertion logic, optionally bound to a named target export — that only land on approval, and an opt-in startup smoke check briefly launches the project's start/dev script in the isolated workspace and polls HTTP `GET /` (sub-500 passes early, only-5xx fails, no answer passes on liveness). Frontend changes additionally go through browser verification in the same deterministic stage: the built/served UI is loaded in a hidden browser window at desktop and mobile viewports, and console/page/network errors, a blank DOM, failed plan `browserAssertions` (a restricted click/fill/expect-text/expect-url DSL — no script escape hatch, same-origin routes only), responsive/accessibility subset errors (horizontal overflow, clipped text, unlabelled controls — a subset, not full WCAG), and configured bundle-budget overruns are hard failures with screenshot/console/DOM evidence artifacts under `.jin/cache/frontend-verify/`. Projects can declare routes, env profiles, a mock-seed/start command, login injection by environment-variable reference (secrets never land in the config file), and bundle budgets in `.jin/frontend-verify.json`; with no build output or server the stage reports an explicit skip/failure instead of faking a pass, and the frontend-evidence gate (passing build/smoke/command or browser assertion, or an explicit plan waiver) still applies. Screenshots are evidence for humans and the repair loop — no vision model judges them in this stage, and the acceptance reviewer is told it cannot see them. Delivery metrics (first-pass rate, acceptance pass rate, repair rounds, tokens per task, scans, request-changes, undos) are recorded locally from instrumentation onwards — never back-filled — and Settings → Data reports them alongside WAL-derived approval and rollback rates.
- Implementation outcomes carry a structured acceptance card in chat: the four pipeline gates (project checks, deterministic assertions, standing constraints, model acceptance — deterministic failures are hard failures the model cannot release, and assertions-only plans skip model review), any constraint intercepts with their rule source/approval, post-commit checks, and a landing ledger (files, line delta, tokens, duration; unmeasured cells say so). Failure opens the evidence by default; older messages without the structured field keep their details text.

## Install

Download the installer for your operating system from [GitHub Releases](https://github.com/ZYF93/Jin/releases).

| Platform | Release files                               |
| -------- | ------------------------------------------- |
| Windows  | `Jin-Windows-<version>-Setup.exe`           |
| macOS    | `Jin-Mac-<version>-Installer.dmg` or `.zip` |
| Linux    | `Jin-Linux-<version>.AppImage` or `.deb`    |

The macOS release includes both a disk image and a ZIP archive. Packaged builds check GitHub Releases for updates by default; Settings → Data & ledger can override this with a generic update feed.

## First run

1. Open Jin and choose **Open project** or **New project**. You can also explore the built-in demo before opening a repository.
2. In **Settings → Model & Provider**, choose OpenAI-compatible or Ollama, enter the endpoint, and provide a model. Refresh the model list or type a model ID directly.
3. Open a Git repository. Jin creates `.jin/config.yaml`, `.jin/.gitignore`, and `.jin/wal.jsonl` for an uninitialized project, then scans the source tree.
4. Describe a change in the chat. Review the intent and architecture diff; approve it to start implementation.
5. Review the implementation result and architecture check. Commit `.jin/wal.jsonl` with the code when you want teammates to share the approved architecture history.

### Provider examples

For an OpenAI-compatible service, use the API base URL and a key from your provider:

```text
Provider:   OpenAI-compatible
Base URL:   https://api.openai.com/v1
Model:      gpt-4.1
API key:    your provider key
```

For a local Ollama server, start Ollama first and use its local endpoint. No API key is required for a default local setup:

```text
Provider:   Ollama
Base URL:   http://localhost:11434
Model:      qwen3:8b
```

Anthropic (Messages API) and Google Gemini are supported as first-class protocols: pick the protocol, endpoint, and model, and Jin maps chat, tool calls, images, and usage accordingly. See [Providers & models](docs/providers.md).

Provider endpoints and available models differ. If refresh cannot discover a model, enter its exact ID in the model field. Jin stores provider credentials using the operating system's secure storage when available.

### Example request

Instead of asking for an unbounded "clean up the project," describe the behavior and constraints you want:

> Add server-side pagination to the project list. Keep the current filters when changing pages, show loading and empty states, and add tests for the page controls. Do not change the project API response format.

Jin should turn this into an intent and a proposed architecture change. Review the affected nodes, their responsibilities, and any risks before approving. If the proposal points at the wrong part of the architecture, refine the request before approval.

## Project files

Jin keeps project-level, team-shareable data in `.jin/` and local caches in the ignored cache directory:

```text
.jin/
  config.yaml       # project name, scan roots, ignore rules, and UI defaults
  wal.jsonl         # approved architecture decisions and version history
  constraints.json  # standing constraint rules (proposals + approved rules)
  .gitignore        # excludes local cache data
  cache/            # local database, LSP data, embeddings, and temporary files
```

Example `.jin/config.yaml`:

```yaml
version: 1
project:
  name: sample-app
  languages:
    - typescript
    - react
scan:
  roots:
    - src
    - electron
  ignore:
    - node_modules
    - dist
    - .git
    - .jin/cache
approval:
  mode: single
  required: 1
ui:
  theme: dark
  glass: subtle
```

You can initialize the current repository from the command line as well:

```bash
pnpm run jin:init --name "sample-app" --languages typescript,react
```

The initialization command is idempotent. It creates the project files if needed and does not truncate an existing WAL. Use `--help` to see the available options.

## Documentation

| Doc                                              | What it covers                                                                               |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| [Getting started](docs/getting-started.md)       | First run, configuring a provider, your first approved change                                |
| [Overview: strengths & limits](docs/overview.md) | When Jin fits, when it does not, and how it compares to Codex/OpenCode/Claude Code           |
| [Providers & models](docs/providers.md)          | All supported protocols, 2026 model presets, custom headers, search endpoint                 |
| [WAL format](docs/wal.md)                        | The `.jin/wal.jsonl` architecture ledger, records, versions, and the Git merge driver        |
| [AGENTS.md rules](docs/agents-md.md)             | The two rule layers, where they are injected, and how language rules reach generated intents |

## Build from source

Requirements: Node.js 24, pnpm 12.15.0 (the repository pins the pnpm version), and Vite+ (`vp`, the unified toolchain CLI used for install, check and test).

```bash
vp install
pnpm dev
```

Useful project commands:

```bash
pnpm typecheck
pnpm lint
pnpm test --run
pnpm build:app          # compile the renderer and Electron main/preload bundles
pnpm pack:dir           # create an unpacked desktop app for the current platform
pnpm dist               # create the platform installer(s)
pnpm verify:electron    # real-Electron frontend verification (xvfb on headless Linux)
pnpm check:readme-numbers # fail if the numbers/version below drift from the tree
```

A pre-commit hook (`.vite-hooks/pre-commit`, installed by `vp install` via the `prepare` script) auto-formats and auto-fixes staged code files (`vp fmt`, `vp lint --fix`), then re-lints with `--max-warnings 0`: anything auto-fix cannot repair blocks the commit instead of failing CI later. Bypass once with `git commit --no-verify`; CI remains the final gate and still enforces zero warnings.

Scan structure extraction runs in a worker thread (`dist-electron/scan-worker.cjs`, built by `pnpm build:app`); if that bundle is missing or the worker fails, the scan falls back to the main thread and says so in the scan warnings. Progress updates reach the renderer as domain patches — only changed light domains (agent/scan status, metrics) are sent; snapshot, proposal, or message changes still send the full state, and node detail is fetched on demand when a node is selected.

LSP-based symbol discovery depends on language servers installed on the user's machine. The architecture scan still works without an LSP server, but symbol-level navigation and diagnostics will be limited for that language.

`pnpm verify:electron` launches the repo's Electron binary (under `xvfb-run` when there is no display) and runs the actual hidden-window frontend verification — screenshots, DOM/console/network capture, auth injection, pixel-baseline record + compare — against a fixture project, or against a real project with `--project <root>`. Pixel baselines live in `.jin/frontend-verify-baselines/` by default and are only (re)written on explicit update (`JIN_UPDATE_PIXEL_BASELINES=1` or `--update-baselines`), never auto-created by a verify run.

By the numbers: ~95,000 lines of TypeScript across the Electron main process, React renderer, and shared IPC layer; 156 test files, 1395 tests; three-platform desktop builds (Windows / macOS / Linux).

## Releases

Push a semantic version tag such as `v1.2.3` to publish installers for Windows, macOS, and Linux:

```bash
git tag v1.2.3
git push origin v1.2.3
```

The release workflow validates the tag, runs typecheck/lint/tests, builds and smoke-tests the desktop app on all three operating systems, then attaches installers and updater metadata to the matching GitHub Release with generated release notes. The workflow uses the repository's `GITHUB_TOKEN`; no personal access token is required. Code signing and notarization credentials are not configured by default.

## License

See [LICENSE](LICENSE).
