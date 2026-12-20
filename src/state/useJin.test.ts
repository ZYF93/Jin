import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { AppState } from "../../shared/ipc";

/**
 * Store navigation + Git freshness regressions. The store touches `window`
 * at creation (demo flag), so stub it before importing.
 */

const jin = {
  gitStatus: vi.fn(),
  gitLog: vi.fn(),
  gitBranches: vi.fn(),
  gitFetch: vi.fn(),
  gitStage: vi.fn(),
  undoImplementation: vi.fn(),
};

let useJin: typeof import("./useJin").useJin;

function appWith(root: string, messages: AppState["messages"] = []): AppState {
  return {
    project: { root },
    messages,
    settings: { language: "en" },
    proposal: null,
    snapshot: null,
    agent: { phase: "idle" },
  } as unknown as AppState;
}

beforeAll(async () => {
  vi.stubGlobal("window", {
    location: { search: "" },
    setTimeout: globalThis.setTimeout,
    jin,
  });
  ({ useJin } = await import("./useJin"));
});

beforeEach(() => {
  vi.clearAllMocks();
  jin.gitStatus.mockResolvedValue({ isRepo: true, root: "/a" });
  jin.gitLog.mockResolvedValue([]);
  jin.gitBranches.mockResolvedValue({ local: [], remote: [], current: null, upstream: null });
  jin.gitFetch.mockResolvedValue({ status: { isRepo: true, root: "/a" } });
  jin.gitStage.mockResolvedValue({ status: { isRepo: true, root: "/a" } });
  useJin.setState({
    app: appWith("/a"),
    page: "workspace",
    leftTab: "intents",
    settingsOpen: false,
    settingsCategory: "model",
    gitStatus: null,
    gitBranches: null,
    gitCommits: [],
    gitHistoryLimit: 30,
    gitLoading: false,
    gitError: null,
    busy: null,
    queue: [],
  });
});

describe("navigation", () => {
  it("closing the constraint library does not resurrect a drawer panel", () => {
    useJin.getState().setLeftTab("constraints");
    expect(useJin.getState().page).toBe("settings");
    expect(useJin.getState().settingsCategory).toBe("constraints");
    useJin.getState().setPage("workspace");
    expect(useJin.getState().page).toBe("workspace");
    // Drawer tab reset: LeftPanel can only render intents/files now.
    expect(useJin.getState().leftTab).toBe("intents");
  });

  it("closing the Git page resets the drawer tab too", () => {
    useJin.getState().setLeftTab("git");
    expect(useJin.getState().page).toBe("git");
    useJin.getState().setPage("workspace");
    expect(useJin.getState().leftTab).toBe("intents");

    useJin.getState().setLeftTab("constraints");
    useJin.getState().setSettingsOpen(false);
    expect(useJin.getState().page).toBe("workspace");
    expect(useJin.getState().leftTab).toBe("intents");
  });

  it("openSettings('general') lands on the first category (model)", () => {
    useJin.setState({ settingsCategory: "look" });
    useJin.getState().openSettings("general");
    expect(useJin.getState().settingsCategory).toBe("model");
    expect(useJin.getState().page).toBe("settings");
  });

  it("openSettings('constraints') then gear does not keep constraints tab", () => {
    useJin.getState().openSettings("constraints");
    expect(useJin.getState().leftTab).toBe("constraints");
    useJin.getState().openSettings("general");
    expect(useJin.getState().settingsCategory).toBe("model");
    expect(useJin.getState().leftTab).toBe("intents");
  });
});

describe("git freshness", () => {
  it("remembers the history limit across git actions", async () => {
    await useJin.getState().loadGitHistory(100);
    expect(jin.gitLog).toHaveBeenLastCalledWith(100);
    await useJin.getState().stageGit(["a.ts"]);
    // runGit reloads history at the remembered limit, not 30.
    expect(jin.gitLog).toHaveBeenLastCalledWith(100);
    await useJin.getState().loadGit();
    expect(jin.gitLog).toHaveBeenLastCalledWith(100);
  });

  it("fetch refreshes the branch list", async () => {
    const ok = await useJin.getState().fetchGit();
    expect(ok).toBe(true);
    expect(jin.gitFetch).toHaveBeenCalledTimes(1);
    expect(jin.gitBranches).toHaveBeenCalledTimes(1);
  });

  it("drops git results that land after a project switch", async () => {
    let resolveStatus: (value: unknown) => void = () => undefined;
    jin.gitStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    const pending = useJin.getState().loadGit();
    useJin.setState({ app: appWith("/b"), gitStatus: null });
    resolveStatus({ isRepo: true, root: "/a" });
    await pending;
    expect(useJin.getState().gitStatus).toBeNull();
  });

  it("undo on the Git page reloads git state", async () => {
    useJin.setState({ page: "git", leftTab: "git" });
    jin.undoImplementation.mockResolvedValue(
      appWith("/a", [
        {
          id: "m1",
          role: "system",
          kind: "implementation",
          content: "restored",
          createdAt: "2026-01-01T00:00:00.000Z",
        } as AppState["messages"][number],
      ]),
    );
    await useJin.getState().undoImplementation("v1");
    expect(jin.gitStatus).toHaveBeenCalledTimes(1);
  });
});
