import { describe, expect, it } from "vite-plus/test";
import {
  extractChecklist,
  importWorkItem,
  intentDraftFromImport,
  parseIssueRef,
  type ImportFetcher,
} from "./import";

describe("parseIssueRef", () => {
  it("parses URLs and shorthand", () => {
    expect(parseIssueRef("https://github.com/ZYF93/Jin/issues/12")).toEqual({
      owner: "ZYF93",
      repo: "Jin",
      number: 12,
      kind: "issue",
    });
    expect(parseIssueRef("https://github.com/ZYF93/Jin/pull/34/files")).toMatchObject({
      number: 34,
      kind: "pull",
    });
    expect(parseIssueRef("ZYF93/Jin#7")).toMatchObject({ number: 7, kind: "issue" });
  });

  it("rejects unresolvable references", () => {
    expect(() => parseIssueRef("#12")).toThrow();
    expect(() => parseIssueRef("https://example.com/a/b/issues/1")).toThrow();
    expect(() => parseIssueRef("owner/repo#0")).toThrow();
  });
});

describe("extractChecklist", () => {
  it("splits open and done items", () => {
    const { open, done } = extractChecklist(
      "- [ ] first\n- [x] second\n* [ ]  third   item \nplain text",
    );
    expect(open).toEqual(["first", "third item"]);
    expect(done).toEqual(["second"]);
  });
});

describe("importWorkItem", () => {
  const issuePayload = {
    title: "Login redirect loops",
    body: "Steps...\n- [ ] no loop on refresh\n- [x] repro confirmed",
    state: "open",
    labels: [{ name: "bug" }, "auth"],
    user: { login: "someone" },
    html_url: "https://github.com/o/r/issues/3",
  };

  it("imports an issue and drafts an intent with checklist acceptance", async () => {
    const fetcher: ImportFetcher = async () => ({ status: 200, json: issuePayload });
    const item = await importWorkItem("o/r#3", { fetcher });
    expect(item.labels).toEqual(["bug", "auth"]);
    expect(item.acceptance).toEqual(["no loop on refresh"]);
    const draft = intentDraftFromImport(item);
    expect(draft.title).toBe("Login redirect loops");
    expect(draft.acceptance).toEqual(["no loop on refresh"]);
    expect(draft.goal).toContain("Imported from o/r#3");
    expect(draft.goal).toContain("repro confirmed");
  });

  it("imports a PR with changed files bounding the task scope", async () => {
    const fetcher: ImportFetcher = async (url) =>
      url.includes("/files")
        ? { status: 200, json: [{ filename: "src/a.ts" }, { filename: "src/b.ts" }] }
        : {
            status: 200,
            json: {
              title: "Fix redirect",
              body: "",
              state: "open",
              labels: [],
              user: { login: "dev" },
              head: { ref: "fix-redirect" },
              base: { ref: "main" },
              draft: false,
            },
          };
    const item = await importWorkItem("https://github.com/o/r/pull/9", { fetcher });
    expect(item.pull).toMatchObject({
      headBranch: "fix-redirect",
      baseBranch: "main",
      changedFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(intentDraftFromImport(item).tasks[0].files).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("rejects traversal refs, unsafe PR paths, and plaintext API bases", async () => {
    expect(() => parseIssueRef("../..#1")).toThrow();
    expect(() => parseIssueRef("owner/..#1")).toThrow();
    const fetcher: ImportFetcher = async () => ({ status: 200, json: issuePayload });
    await expect(
      importWorkItem({ owner: "..", repo: "..", number: 1, kind: "issue" }, { fetcher }),
    ).rejects.toThrow(/Invalid owner/);
    await expect(
      importWorkItem("o/r#3", { fetcher, apiBase: "http://api.github.com", token: "secret" }),
    ).rejects.toThrow(/https/);
    const prFetcher: ImportFetcher = async (url) =>
      url.includes("/files")
        ? {
            status: 200,
            json: [
              { filename: "src/ok.ts" },
              { filename: "../escape.ts" },
              { filename: "/abs.ts" },
              { filename: "src\\win.ts" },
            ],
          }
        : {
            status: 200,
            json: {
              title: "PR",
              body: "",
              state: "open",
              labels: [],
              user: {},
              head: {},
              base: {},
            },
          };
    const item = await importWorkItem("o/r/pull/9", { fetcher: prFetcher });
    expect(item.pull?.changedFiles).toEqual(["src/ok.ts"]);
  });

  it("pages through PR files beyond the first 100", async () => {
    const pages: string[] = [];
    const fetcher: ImportFetcher = async (url) => {
      if (url.includes("/files")) {
        pages.push(url);
        const page = Number(new URL(url).searchParams.get("page"));
        const count = page === 1 ? 100 : 2;
        return {
          status: 200,
          json: Array.from({ length: count }, (_, index) => ({
            filename: `src/f${page}-${index}.ts`,
          })),
        };
      }
      return {
        status: 200,
        json: {
          title: "Big PR",
          body: "",
          state: "open",
          labels: [],
          user: {},
          head: {},
          base: {},
        },
      };
    };
    const item = await importWorkItem("o/r/pull/10", { fetcher });
    expect(pages).toHaveLength(2);
    expect(item.pull?.changedFiles).toHaveLength(102);
  });

  it("fails explicitly on 404 instead of drafting an empty intent", async () => {
    const fetcher: ImportFetcher = async () => ({ status: 404, json: null });
    await expect(importWorkItem("o/r#99", { fetcher })).rejects.toThrow(/not found/);
  });
});
