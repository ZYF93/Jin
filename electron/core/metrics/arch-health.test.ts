import { describe, expect, it } from "vite-plus/test";
import { collectGitChurn, parseGitChurn } from "./arch-health";

describe("git churn (item 38)", () => {
  it("parses numstat with renames and binary rows", () => {
    const churn = parseGitChurn(
      [
        "commit aaa",
        "10\t2\tsrc/a.ts",
        "-\t-\tassets/logo.png",
        "commit bbb",
        "3\t1\tsrc/a.ts",
        "5\t0\tsrc/{old.ts => new.ts}",
        "1\t1\t.jin/wal.jsonl",
      ].join("\n"),
    );
    expect(churn[0]).toMatchObject({ path: "src/a.ts", commits: 2, additions: 13, deletions: 3 });
    expect(churn.map((entry) => entry.path)).toContain("src/new.ts");
    expect(churn.map((entry) => entry.path)).not.toContain(".jin/wal.jsonl");
  });

  it("reports unavailable churn instead of inventing numbers", async () => {
    const result = await collectGitChurn("/tmp", {
      run: async () => ({ stdout: "", code: 128, stderr: "not a git repository" }),
    });
    expect(result.churn).toEqual([]);
    expect(result.warning).toContain("not a git repository");
  });
});
