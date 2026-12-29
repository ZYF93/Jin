# jin-sandbox-helper (D23)

Windows confinement helper: AppContainer (no capabilities) + Job Object,
protocol in `main.cpp` / `docs/sandbox.md`. Fail-closed: any confinement
failure exits 125 without running the child.

Build on Windows (VS 2022 + CMake):

```powershell
cmake -S native/windows-sandbox-helper -B native/windows-sandbox-helper/build -A x64
cmake --build native/windows-sandbox-helper/build --config Release
# -> native/windows-sandbox-helper/build/Release/jin-sandbox-helper.exe
```

`electron-builder.json5` ships it next to `Jin.exe` via `win.extraResources`
(that is where `windowsHelperCandidates` looks). `pnpm dist:win` first runs
`scripts/check-windows-helper.mjs`, which fails loudly if the exe is absent
instead of packaging a pretend sandbox.

**Not verified on real Windows hardware yet.** Before claiming
`windows-helper` isolation in a release, validate on Windows: `--self-test`,
workspace read/write, credential-store read denial, network denial,
grandchild reaping, exit-code passthrough, profile/ACL cleanup. Known v1
limitation: network stays denied even without `--deny-network` (no
capability grant implemented yet).
