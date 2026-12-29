import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { JinConfig } from "../project/config";
import { languageIdForPath } from "../lsp/client";
import { listSourceFiles, scanProject } from "./scanner";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "jin-rust-cpp-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  return root;
}

function config(): JinConfig {
  return {
    version: 1,
    project: { name: "Native", languages: ["rust", "cpp"] },
    scan: { roots: ["."], ignore: [] },
    approval: { mode: "single", required: 1 },
    ui: { theme: "dark", glass: "subtle" },
  };
}

describe("Rust + C/C++ scanning (item 28)", () => {
  it("maps extensions to LSP language ids", () => {
    expect(languageIdForPath("src/main.rs")).toBe("rust");
    expect(languageIdForPath("src/a.c")).toBe("c");
    expect(languageIdForPath("src/a.hpp")).toBe("cpp");
    expect(languageIdForPath("src/a.hh")).toBe("cpp");
  });

  it("extracts Rust modules, exports and crate imports", () => {
    const root = fixture({
      "src/main.rs":
        "mod engine;\nuse crate::engine::Engine;\nfn main() { let _ = Engine::new(); }\n",
      "src/engine/mod.rs":
        "pub struct Engine;\nimpl Engine { pub fn new() -> Self { Engine } }\npub fn start() {}\n",
    });
    const scan = scanProject(root, config());
    const paths = scan.files.map((file) => file.path);
    expect(paths).toContain("src/main.rs");
    expect(paths).toContain("src/engine/mod.rs");
    const engine = scan.files.find((file) => file.path === "src/engine/mod.rs");
    expect(engine?.exports).toContain("Engine");
    const main = scan.files.find((file) => file.path === "src/main.rs");
    expect(main?.imports.join(" ")).toContain("engine");
    expect(listSourceFiles(root, config()).files).toContain("src/main.rs");
  });

  it("extracts C++ includes, classes and functions", () => {
    const root = fixture({
      "src/main.cpp":
        '#include "engine.hpp"\n#include <vector>\nint main() { Engine engine; return engine.run(); }\n',
      "src/engine.hpp": "#pragma once\nclass Engine {\n public:\n  int run();\n};\nint helper();\n",
      "src/util.c": '#include "util.h"\nint util_add(int a, int b) { return a + b; }\n',
      "src/util.h": "#pragma once\nint util_add(int a, int b);\n",
    });
    const scan = scanProject(root, config());
    const main = scan.files.find((file) => file.path === "src/main.cpp");
    expect(main?.imports.join(" ")).toContain("engine");
    const header = scan.files.find((file) => file.path === "src/engine.hpp");
    expect(header?.exports).toContain("Engine");
    expect(scan.files.map((file) => file.path)).toContain("src/util.c");
  });
});
