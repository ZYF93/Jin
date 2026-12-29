# Execution sandbox

[简体中文](sandbox.zh-CN.md)

The sandbox restricts **agent** shell commands and project checks
(settings → Execution isolation → Sandbox). It is not a full OS sandbox;
every run reports the isolation levels actually achieved
(`networkIsolation`, `filesystemIsolation`, `readIsolation`) in the tool
result and `.jin/cache/shell-audit.jsonl`, and `"none"` is reported
as-is rather than papered over.

## Default: on (evaluation)

Sandbox is **on by default** for new installs and for stored settings
that never set it. A stored explicit `false` is preserved — upgrading
never flips a user who opted out.

Why on: the agent runs model-written commands. With the sandbox off, a
command inherits the full environment (provider keys, cloud
credentials), the real HOME, and unrestricted network/filesystem. The
failure mode of "on" is visible and recoverable (a check fails because
it needed a token or the network; turn the sandbox off for that
project), while the failure mode of "off" is silent credential
exposure. That asymmetry decides the default.

Known breakage when on, all with the same remedy (turn it off, or fix
the project to not need it during checks):

- Private registries / codegen that need tokens from the environment
  (secret-looking variables are stripped; `.npmrc` under HOME is masked
  and HOME is redirected).
- Dependency installs or tests that need the network (blocked where
  the platform supports it).
- Tools that write caches outside the workspace (HOME/TMPDIR are
  redirected into `.jin/cache/sandbox-*`; other outside writes are
  blocked read-only on Linux/macOS).

## What it does

- **Environment whitelist.** Only toolchain variables pass;
  secret-looking names (`*_KEY`, `*_TOKEN`, …) are stripped even if
  whitelisted. HOME/TMPDIR point inside the workspace.
- **Network.** Linux `unshare` network namespace, macOS `sandbox-exec`
  deny-network, Windows only via a detected native helper (below).
- **Writes.** Outside-workspace writes are prevented where possible
  (Linux mount namespace / bubblewrap read-only bind, macOS profile
  write whitelist). Inside-workspace writes are detected against the
  approved paths after the run and reported as violations; nothing is
  rolled back.
- **Reads, tiered.** Tier 1 (implemented): known credential stores
  under the real HOME — `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.azure`,
  `~/.kube`, `~/.config/gcloud`, `~/.config/gh`, `~/.docker`,
  `~/Library/Keychains`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials` —
  are masked (Linux: empty dir / `/dev/null` bind-mounted over them;
  macOS: `(deny file-read*)`). Workspace and toolchain paths stay
  readable, and so does the rest of the filesystem: a build needs its
  toolchain, and a full read whitelist would break compilers, SDKs and
  package caches in ways that are hard to predict per project. A
  project living inside a sensitive directory keeps its own files
  readable (workspace tier wins). `readIsolation: "sensitive-masked"`
  means exactly tier 1, not a read whitelist.
- **Diff secret scan.** Staged edits (`write_file` / `apply_patch`)
  are scanned on added lines only for private keys and known token
  formats; a match refuses the edit with a redacted finding. Use an
  environment variable, or mark a fake fixture line with a
  `jin-allow-secret` comment.

## Windows helper (feasibility + protocol)

There is no built-in Windows mechanism, deliberately: Job Objects bound
resources but grant no filesystem/network whitelist, and a restricted
token or AppContainer must be created with native Win32 calls
(`CreateRestrictedToken`, `CreateAppContainerProfile`,
`CreateProcessAsUser`, WFP filters for network) **before** the child
starts — Node's `spawn` cannot do any of that, and pretending
otherwise would report isolation that does not exist.

Feasible path: a small native helper binary (C++/Rust, signed with the
app) that sets up the token/AppContainer + Job Object, then execs the
command. Jin already contains the detection and wrapping side; it uses
a helper only when one is present **and** its self-test passes:

- Discovery order: `JIN_SANDBOX_HELPER` environment variable, then
  `jin-sandbox-helper.exe` next to the app executable.
- Probe: `<helper> --self-test` must exit 0.
- Run protocol:
  `<helper> --root <workspace> --deny-network --mask-sensitive-reads -- <exe> <args…>`
  The helper must pass through the child's exit code, stdio, and
  termination, and must not widen access beyond `--root` (read/write),
  the toolchain (read), and the masked credential stores (no read).
- When active, reports show `windows-helper` for all three isolation
  levels. When absent or failing its probe, Windows reports `"none"`
  and relies on env whitelist + HOME redirect + write detection.

Until a helper ships, Windows users who need real isolation should run
Jin inside WSL2 or a VM; the settings copy says the same.
