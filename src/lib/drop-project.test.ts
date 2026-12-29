import { describe, expect, it } from "vite-plus/test";
import { decideProjectDrop, projectDropConfirmText, type ProjectDropFacts } from "./drop-project";

const base: ProjectDropFacts = {
  path: "/home/u/other",
  isDirectoryEntry: true,
  mimeType: "",
  currentRoot: "/home/u/current",
  running: false,
};

describe("project drop policy", () => {
  it("opens a dropped folder when idle or when no project is open", () => {
    expect(decideProjectDrop(base)).toBe("open");
    expect(decideProjectDrop({ ...base, currentRoot: null, running: true })).toBe("open");
  });

  it("requires confirmation before switching away from running work", () => {
    expect(decideProjectDrop({ ...base, running: true })).toBe("confirm");
  });

  it("never claims files, images, or pathless drops as projects", () => {
    expect(decideProjectDrop({ ...base, isDirectoryEntry: false })).toBe("ignore");
    expect(decideProjectDrop({ ...base, mimeType: "image/png" })).toBe("ignore");
    expect(decideProjectDrop({ ...base, path: "" })).toBe("ignore");
  });

  it("ignores dropping the already-open project (slash variants included)", () => {
    expect(decideProjectDrop({ ...base, path: "/home/u/current" })).toBe("ignore");
    expect(decideProjectDrop({ ...base, path: "/home/u/current/" })).toBe("ignore");
    expect(
      decideProjectDrop({ ...base, path: "C:\\work\\proj", currentRoot: "C:/work/proj" }),
    ).toBe("ignore");
  });

  it("falls back to claiming the path when the entry API has no verdict", () => {
    expect(decideProjectDrop({ ...base, isDirectoryEntry: null })).toBe("open");
    expect(decideProjectDrop({ ...base, isDirectoryEntry: null, running: true })).toBe("confirm");
  });

  it("confirmation copy names the target in both languages", () => {
    expect(projectDropConfirmText("/home/u/other", "zh")).toContain("/home/u/other");
    expect(projectDropConfirmText("/home/u/other", "zh")).toContain("任务正在运行");
    expect(projectDropConfirmText("/home/u/other", "en")).toContain("Open /home/u/other?");
  });
});
