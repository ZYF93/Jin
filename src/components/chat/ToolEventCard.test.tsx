import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vite-plus/test";

// ToolEventCard imports Spinner from ui.tsx, whose chain reaches useJin
// (touches `window` at store creation). These tests only render cards.
vi.mock("../../state/useJin", () => ({ useJin: () => null }));
import type { ChatToolEvent } from "../../../shared/ipc";
import {
  LegacyDetails,
  ReasoningBlock,
  ToolEventCard,
  ToolEventList,
  errorCategoryKey,
  formatToolDuration,
  groupToolEvents,
  isReadOnlyTool,
} from "./ToolEventCard";

function event(partial: Partial<ChatToolEvent> & { id: string }): ChatToolEvent {
  return {
    tool: "read_file",
    status: "success",
    argsPreview: "src/app.ts",
    startedAt: "2026-12-21T10:00:00.000Z",
    ...partial,
  };
}

describe("tool event helpers", () => {
  it("formats durations across units", () => {
    assert.equal(formatToolDuration(undefined), null);
    assert.equal(formatToolDuration(240), "240ms");
    assert.equal(formatToolDuration(1_240), "1.2s");
    assert.equal(formatToolDuration(75_000), "1m 15s");
  });

  it("classifies read-only tools and aggregates consecutive probes", () => {
    assert.equal(isReadOnlyTool("grep"), true);
    assert.equal(isReadOnlyTool("write_file"), false);
    const groups = groupToolEvents([
      event({ id: "1", tool: "grep" }),
      event({ id: "2", tool: "read_file" }),
      event({ id: "3", tool: "write_file" }),
      event({ id: "4", tool: "glob" }),
    ]);
    assert.deepEqual(
      groups.map((group) => group.kind),
      ["group", "single", "single"],
    );
  });

  it("maps error categories to human copy, tolerating separators", () => {
    assert.equal(errorCategoryKey("scope"), "chat.toolError.scope");
    assert.equal(errorCategoryKey("not-found"), "chat.toolError.not_found");
    assert.equal(errorCategoryKey("mystery"), null);
    assert.equal(errorCategoryKey(undefined), null);
  });
});

describe("ToolEventCard", () => {
  it("renders a successful call collapsed to its summary line", () => {
    const markup = renderToStaticMarkup(
      <ToolEventCard
        event={event({
          id: "ok",
          durationMs: 240,
          argsJson: '{"path":"src/app.ts"}',
          resultText: "file body that stays folded",
        })}
      />,
    );
    assert.match(markup, /Read file/);
    assert.match(markup, /src\/app\.ts/);
    assert.match(markup, /240ms/);
    assert.doesNotMatch(markup, /file body that stays folded/);
    assert.match(markup, /aria-expanded="false"/);
  });

  it("renders a failed call expanded with result and human error category", () => {
    const markup = renderToStaticMarkup(
      <ToolEventCard
        event={event({
          id: "bad",
          tool: "run_shell",
          status: "error",
          isError: true,
          errorCategory: "scope",
          argsPreview: "rm -rf /",
          resultText: "blocked by whitelist",
          worker: "w2",
        })}
      />,
    );
    assert.match(markup, /Run command/);
    assert.match(markup, /blocked by whitelist/);
    assert.match(markup, /outside the approved whitelist/);
    assert.match(markup, /worker w2/);
    assert.match(markup, /aria-expanded="true"/);
  });

  it("keeps a running call open and labelled", () => {
    const markup = renderToStaticMarkup(
      <ToolEventCard event={event({ id: "run", tool: "grep", status: "running" })} />,
    );
    assert.match(markup, /running/);
    assert.match(markup, /aria-expanded="true"/);
  });

  it("aggregates consecutive read-only probes under one counted group", () => {
    const markup = renderToStaticMarkup(
      <ToolEventList
        events={[
          event({ id: "1", tool: "grep", argsPreview: "TODO" }),
          event({ id: "2", tool: "read_file", argsPreview: "src/a.ts" }),
          event({ id: "3", tool: "write_file", argsPreview: "src/b.ts" }),
        ]}
      />,
    );
    assert.match(markup, /2 read-only probes/);
    assert.match(markup, /Write file/);
  });
});

describe("ReasoningBlock", () => {
  it("folds settled reasoning to a summary with duration", () => {
    const markup = renderToStaticMarkup(
      <ReasoningBlock text={"first thought\nsecond thought"} durationMs={3_200} />,
    );
    assert.match(markup, /Thought for 3\.2s/);
    assert.doesNotMatch(markup, /second thought/);
  });

  it("shows reasoning while streaming", () => {
    const markup = renderToStaticMarkup(<ReasoningBlock text="live thought" streaming />);
    assert.match(markup, /live thought/);
  });
});

describe("LegacyDetails", () => {
  const details = "checks passed\n---\n[✓] read_file · src/a.ts\n[✗] run_shell · boom";

  it("renders the legacy folded tool log for old messages", () => {
    const markup = renderToStaticMarkup(<LegacyDetails details={details} kind="implementation" />);
    assert.match(markup, /checks passed/);
    assert.match(markup, /2 tool calls/);
    assert.match(markup, /run_shell/);
  });

  it("suppresses the log when structured tool events replace it", () => {
    const markup = renderToStaticMarkup(
      <LegacyDetails details={details} kind="implementation" suppressToolLog />,
    );
    assert.match(markup, /checks passed/);
    assert.doesNotMatch(markup, /run_shell/);
  });
});
