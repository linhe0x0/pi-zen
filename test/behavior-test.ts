/**
 * Behavioral harness: drives src/pi-zen.ts through simulated pi events and
 * asserts on the rendered lines of the live and persisted summary rows.
 * Run: node test/behavior-test.ts
 */

import assert from "node:assert/strict";
import { Text } from "@earendil-works/pi-tui";
import turnSummaryExtension from "../src/pi-zen.ts";

const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const theme = {
  fg: (_role: string, text: string) => text,
  italic: (text: string) => text,
  bg: (_role: string, text: string) => text,
};

interface FakeEntry {
  type: string;
  data?: unknown;
  obj: object;
}

function makeHarness() {
  const handlers = new Map<string, Array<(event: never, ctx?: never) => void>>();
  const entries: FakeEntry[] = [];
  const entryRenderers = new Map<string, (entry: object, options: never, theme: never) => unknown>();
  const applied = new Map<string, unknown>();
  const liveEntryObj = {};

  const pi = {
    on(name: string, fn: (event: never, ctx?: never) => void) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerToolRenderer(factory: (name: string, next: () => unknown) => unknown) {
      for (const [name, renderers] of Object.entries(nativeRenderers)) applied.set(name, factory(name, () => renderers));
    },
    registerEntryRenderer(type: string, fn: (entry: object, options: never, theme: never) => unknown) {
      entryRenderers.set(type, fn);
    },
    appendEntry(type: string, data?: unknown) {
      const obj: object = type === "turn-summary-live" ? liveEntryObj : { data };
      const entry: FakeEntry = { type, data, obj };
      entries.push(entry);
      return entry.obj;
    },
    getSettings: () => ({}),
  };

  turnSummaryExtension(pi as never);

  const emit = (name: string, event?: unknown, ctx?: unknown) => {
    for (const fn of handlers.get(name) ?? []) fn(event as never, ctx as never);
  };

  const render = (entry: FakeEntry, width = 100, expanded = false): string => {
    const renderer = entryRenderers.get(entry.type);
    assert.ok(renderer, `no renderer for ${entry.type}`);
    const options = { expanded, keyText: () => "", keyHint: () => "ctrl+o to expand" };
    const region = renderer(entry.obj, options as never, theme as never) as
      | { render(w: number): readonly string[] }
      | undefined;
    if (!region) return "";
    return stripAnsi(region.render(width).join("\n"));
  };

  return { pi, emit, entries, render, liveEntryObj, applied };
}

const sessionCtx = { ui: { setHiddenThinkingLabel() {}, notify() {} } };

function thinkingEvent(text: string) {
  return { message: { role: "assistant", content: [{ type: "thinking", thinking: text }] } };
}

function textEvent(text: string) {
  return { message: { role: "assistant", content: [{ type: "text", text }] } };
}

/**
 * Fake native tool renderers, capturing the same context contract pi's
 * built-in renderers use (state.startedAt, isPartial, Elapsed line).
 */
const nativeRenderers = {
  bash: {
    renderCall(
      args: { command?: string },
      _theme: unknown,
      ctx: { executionStarted: boolean; state: Record<string, unknown> },
    ) {
      if (ctx.executionStarted && ctx.state.startedAt === undefined) ctx.state.startedAt = Date.now();
      return new Text(`$ ${args.command ?? ""}`, 0, 0);
    },
    renderResult(
      result: { content?: Array<{ type: string; text?: string }> },
      options: { isPartial: boolean },
      _theme: unknown,
      ctx: { state: Record<string, unknown> },
    ) {
      const output = (result.content ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      let text = output;
      if (options.isPartial && ctx.state.startedAt !== undefined) {
        const elapsed = (Date.now() - (ctx.state.startedAt as number)) / 1000;
        text += `${output ? "\n" : ""}Elapsed ${elapsed.toFixed(1)}s`;
      }
      return new Text(text, 0, 0);
    },
  },
  read: {
    renderCall(args: { path?: string }) {
      return new Text(`read ${args.path ?? ""}`, 0, 0);
    },
  },
  edit: {
    renderCall(args: { path?: string }) {
      return new Text(`edit ${args.path ?? ""}`, 0, 0);
    },
  },
  subagent: {
    renderCall(args: { agent?: string }) {
      return new Text(`subagent ${args.agent ?? "?"}`, 0, 0);
    },
  },
};

const tests: Array<[string, () => Promise<void>]> = [
  [
    "streaming thought shows its latest line; summary stays uncounted",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("message_update", thinkingEvent("Verify:"));
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live, "live row appended");
      const first = h.render(live);
      assert.match(first, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Verify:/, `spinner + first fragment:\n${first}`);
      assert.ok(!first.includes("1 thought"), `not counted while streaming:\n${first}`);
      h.emit("message_update", thinkingEvent("Verify:\nchecking the config now"));
      const grown = h.render(live);
      assert.match(grown, /checking the config now/, `latest fragment shown:\n${grown}`);
      assert.ok(!grown.includes("Verify:"), `superseded fragment dropped:\n${grown}`);
      h.emit(
        "message_update",
        thinkingEvent("Verify:\nchecking the config now step by step until the very end of the line"),
      );
      const tail = h.render(live, 40);
      assert.match(tail.trimEnd(), /…$/, `trailing ellipsis when overflowing:\n${tail}`);
      assert.match(tail, /checking the config/, `head of the latest line kept:\n${tail}`);
      assert.ok(!tail.includes("end of the line"), `overflowing tail is cut:\n${tail}`);
      const expanded = h.render(live, 100, true);
      assert.match(expanded, /step by step/, `expanded shows the streaming line:\n${expanded}`);
      const narrow = h.render(live, 22, true);
      assert.match(narrow, /…/, `one line truncated with ellipsis:\n${narrow}`);
      assert.ok(!narrow.includes("Verify:"), `narrow view keeps the tail:\n${narrow}`);
    },
  ],
  [
    "long streaming thought keeps following the latest line; persisted copy stays preview-sized",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      const head = "filler reasoning ".repeat(400);
      const tail = "the answer is in the cache layer";
      h.emit("message_update", thinkingEvent(head));
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live, "live row appended");
      h.emit("message_update", thinkingEvent(`${head}\n${tail}`));
      const out = h.render(live);
      assert.match(
        out,
        new RegExp(`[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ${tail}`),
        `preview follows the tail past the persisted cap:\n${out}`,
      );
      h.emit("message_end", {
        message: { role: "assistant", content: [{ type: "thinking", thinking: `${head}\n${tail}` }] },
      });
      h.emit("agent_end");
      const summary = h.entries.filter((entry) => entry.type === "turn-summary").pop();
      assert.ok(summary, "persisted summary appended");
      const data = summary.data as { items: Array<{ kind: string; text: string }> };
      const thought = data.items.find((item) => item.kind === "thought");
      assert.ok(thought, "thought persisted");
      assert.ok(
        thought.text.length <= 300,
        `persisted thought stays preview-sized (got ${thought.text.length})`,
      );
      assert.ok(!thought.text.includes(tail), "persisted preview is the head, not the live tail");
    },
  ],
  [
    "closing a thought counts it and clears the active line",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("message_update", thinkingEvent("first thought"));
      h.emit("message_end", {
        message: { role: "assistant", content: [{ type: "thinking", thinking: "first thought" }] },
      });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      const closed = h.render(live);
      assert.match(closed, /▸ 1 thought/);
      assert.ok(!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(closed), `summary line has no activity indicator:\n${closed}`);
      assert.ok(!closed.includes("first thought"), `active line gone once counted:\n${closed}`);
      h.emit("message_start", { message: { role: "assistant", content: [] } });
      h.emit("message_update", thinkingEvent("second thought"));
      const second = h.render(live);
      assert.match(second, /1 thought/);
      assert.match(second, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] second thought/);
      h.emit("message_end", {
        message: { role: "assistant", content: [{ type: "thinking", thinking: "second thought" }] },
      });
      assert.match(h.render(live), /2 thoughts/);
    },
  ],
  [
    "assistant text closes the streaming thought before the flush",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("message_update", thinkingEvent("half-open thought"));
      h.emit("message_update", textEvent("Here is what I found"));
      const summary = h.entries.find((entry) => entry.type === "turn-summary");
      assert.ok(summary, "persisted summary appended at the text boundary");
      const data = summary.data as { counts: Record<string, number> };
      assert.equal(data.counts.thoughts, 1, "open thought closed into the flush");
    },
  ],
  [
    "running tool renders natively: one collapsed line, full row when expanded",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      await sleep(600);
      const out = h.render(live);
      assert.match(out, /\$ npm test/, `native call line:\n${out}`);
      assert.ok(!/bash npm test/.test(out), "not the plain fallback line");
      const collapsedLines = out.split("\n").filter((line) => line.trim().length > 0);
      assert.equal(collapsedLines.length, 1, `collapsed active row is one line:\n${out}`);
      h.emit("tool_execution_update", {
        toolCallId: "t1",
        toolName: "bash",
        partialResult: { content: [{ type: "text", text: "streaming output" }] },
      });
      const streamed = h.render(live);
      assert.equal(
        streamed.split("\n").filter((line) => line.trim().length > 0).length,
        1,
        `collapsed row stays one line while streaming:\n${streamed}`,
      );
      const expanded = h.render(live, 100, true);
      assert.match(expanded, /streaming output/, `expanded shows the partial output:\n${expanded}`);
      assert.match(expanded, /Elapsed/, `expanded shows the elapsed timer:\n${expanded}`);
      h.emit("tool_execution_end", {
        toolCallId: "t1",
        durationMs: 2100,
        isError: false,
        result: { content: [{ type: "text", text: "ok" }] },
      });
      const done = h.render(live);
      assert.match(done, /1 command/);
      assert.ok(!done.includes("$ npm test"), `tool row gone after completion:\n${done}`);
    },
  ],
  [
    "tools without a captured renderer fall back to the plain line",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "m1", toolName: "mystery", args: { path: "x.bin" } });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      await sleep(600);
      const out = h.render(live);
      assert.match(out, /mystery x\.bin/, `plain fallback line:\n${out}`);
    },
  ],
  [
    "running tool appears below the summary only after the 500ms debounce",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("message_update", thinkingEvent("thought one"));
      h.emit("message_end", {
        message: { role: "assistant", content: [{ type: "thinking", thinking: "thought one" }] },
      });
      h.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      const before = h.render(live);
      assert.ok(!before.includes("npm test"), `no tool row before debounce:\n${before}`);
      await sleep(600);
      const after = h.render(live);
      assert.match(after, /1 thought/);
      assert.match(after, /\$ npm test/, `tool row shown after debounce:\n${after}`);
      const lines = after.split("\n");
      assert.equal(lines.length, 3, `summary, blank gap, active row:\n${after}`);
      assert.equal(lines[1].trim(), "", `blank line between summary and active row:\n${after}`);
    },
  ],
  [
    "completed tool merges into counts and its row disappears",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      await sleep(600);
      assert.match(h.render(live), /\$ npm test/);
      h.emit("tool_execution_end", {
        toolCallId: "t1",
        durationMs: 2100,
        isError: false,
        result: { content: [{ type: "text", text: "ok" }] },
      });
      const after = h.render(live);
      assert.match(after, /1 command/);
      assert.ok(!after.includes("npm test"), `tool row gone after completion:\n${after}`);
    },
  ],
  [
    "fast tool never flashes its own line",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "t2", toolName: "read", args: { path: "src/index.ts" } });
      h.emit("tool_execution_end", { toolCallId: "t2", durationMs: 12, isError: false, result: { content: [] } });
      await sleep(600);
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live, "summary row appears for the completed read");
      const out = h.render(live);
      assert.match(out, /1 read/);
      assert.ok(!out.includes("src/index.ts"), `fast tool never shown as a line:\n${out}`);
    },
  ],
  [
    "counts stay completed-only while a tool runs",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "sleep 5" } });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      await sleep(600);
      const out = h.render(live);
      assert.ok(!/command/.test(out), `no completed count while running:\n${out}`);
      assert.match(out, /sleep 5/);
    },
  ],
  [
    "bucket mapping: powershell is a command, write an edit, find/grep/ls reads",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      const calls: Array<[string, Record<string, string>]> = [
        ["powershell", { command: "Get-ChildItem" }],
        ["write", { path: "new.ts" }],
        ["find", { pattern: "a" }],
        ["grep", { pattern: "b" }],
        ["ls", { path: "." }],
        ["webSearch", { query: "c" }],
      ];
      for (const [index, [toolName, args]] of calls.entries()) {
        h.emit("tool_execution_start", { toolCallId: `b${index}`, toolName, args });
        h.emit("tool_execution_end", {
          toolCallId: `b${index}`,
          durationMs: 5,
          isError: false,
          result: { content: [] },
        });
      }
      h.emit("message_start", { message: { role: "user", content: "next" } });
      const summary = h.entries.find((entry) => entry.type === "turn-summary");
      assert.ok(summary);
      const data = summary.data as { counts: Record<string, number> };
      assert.equal(data.counts.commands, 1, "powershell → commands");
      assert.equal(data.counts.edits, 1, "write → edits");
      assert.equal(data.counts.reads, 3, "find/grep/ls → reads");
      assert.equal(data.counts.tools, 1, "webSearch → tools");
      assert.equal(h.render(summary), "", "persisted copy hidden in the live session");
      assert.match(h.render(summary), /▸ 1 command, 1 edit, 3 reads, 1 tool/);
    },
  ],
  [
    "flush freezes the live row; the persisted copy stays hidden until a rebuild",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("message_update", thinkingEvent("thought"));
      h.emit("tool_execution_start", { toolCallId: "t1", toolName: "edit", args: { path: "a.ts" } });
      h.emit("tool_execution_end", { toolCallId: "t1", durationMs: 100, isError: false, result: { content: [] } });
      h.emit("tool_execution_start", { toolCallId: "t2", toolName: "bash", args: { command: "slow" } });
      await sleep(600);
      h.emit("message_start", { message: { role: "user", content: "go on" } });
      const summary = h.entries.find((entry) => entry.type === "turn-summary");
      assert.ok(summary, "persisted summary appended");
      const data = summary.data as { counts: Record<string, number>; items: unknown[] };
      assert.equal(data.counts.edits, 1);
      assert.equal(data.counts.thoughts, 1);
      assert.equal(data.counts.commands, 0, "still-running tool not counted");
      assert.equal(data.items.length, 2);
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      const frozenLine = h.render(live);
      assert.match(frozenLine, /▸ 1 edit, 1 thought/, `live row freezes into the summary:\n${frozenLine}`);
      assert.ok(!frozenLine.includes("slow"), `running tool not in frozen view:\n${frozenLine}`);
      assert.equal(h.render(summary), "", "persisted copy hidden in the live session");
      assert.match(h.render(summary), /1 edit, 1 thought/, "persisted copy visible on rebuild replay");
    },
  ],
  [
    "expanded live view includes the running tool",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      await sleep(600);
      const out = h.render(live, 100, true);
      assert.match(out, /npm test/);
    },
  ],
  [
    "parallel tools each get a debounced line in start order",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "a", toolName: "read", args: { path: "a.ts" } });
      h.emit("tool_execution_start", { toolCallId: "b", toolName: "read", args: { path: "b.ts" } });
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      await sleep(600);
      const out = h.render(live);
      const ia = out.indexOf("a.ts");
      const ib = out.indexOf("b.ts");
      assert.ok(ia !== -1 && ib !== -1 && ia < ib, `both lines in start order:\n${out}`);
      h.emit("tool_execution_end", { toolCallId: "a", durationMs: 700, isError: false, result: { content: [] } });
      const after = h.render(live);
      assert.match(after, /1 read/);
      assert.ok(!after.includes("a.ts"), "finished parallel tool merges");
      assert.match(after, /b\.ts/, "other parallel tool stays");
    },
  ],
  [
    "stays inert inside a subagent runner process",
    async () => {
      process.env.PI_SUBAGENT_CHILD = "1";
      try {
        const h = makeHarness();
        h.emit("session_start", {}, sessionCtx);
        h.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
        h.emit("tool_execution_end", { toolCallId: "t1", durationMs: 100, isError: false, result: { content: [] } });
        await sleep(600);
        assert.equal(h.applied.size, 0, "no tool renderers hidden");
        assert.equal(h.entries.length, 0, "no summary entries appended");
      } finally {
        delete process.env.PI_SUBAGENT_CHILD;
      }
    },
  ],
  [
    "native tools pass through to pi and never fold into the summary",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("tool_execution_start", { toolCallId: "s1", toolName: "subagent", args: { agent: "reviewer" } });
      h.emit("tool_execution_update", {
        toolCallId: "s1",
        toolName: "subagent",
        partialResult: { content: [{ type: "text", text: "streaming" }] },
      });
      await sleep(600);
      assert.equal(h.applied.get("subagent"), nativeRenderers.subagent, "subagent resolver returns the native renderers unchanged");
      assert.notEqual(h.applied.get("bash"), nativeRenderers.bash, "other tools stay hidden behind empty renderers");
      assert.equal(h.entries.find((entry) => entry.type === "turn-summary-live"), undefined, "no live summary row for a native-only turn");
      h.emit("tool_execution_end", { toolCallId: "s1", durationMs: 5000, isError: false, result: { content: [] } });
      h.emit("message_start", { message: { role: "user", content: "next" } });
      assert.equal(h.entries.find((entry) => entry.type === "turn-summary"), undefined, "no persisted summary for a native-only turn");
    },
  ],
  [
    "persisted summaries render on rebuild; stale live rows stay hidden",
    async () => {
      const h = makeHarness();
      h.emit("session_start", {}, sessionCtx);
      h.emit("message_update", thinkingEvent("thought"));
      h.emit("tool_execution_start", { toolCallId: "t1", toolName: "read", args: { path: "x.ts" } });
      h.emit("tool_execution_end", { toolCallId: "t1", durationMs: 5, isError: false, result: { content: [] } });
      h.emit("message_start", { message: { role: "user", content: "next" } });
      h.emit("session_start", {}, sessionCtx); // simulate reload: entries replay fresh
      const summary = h.entries.find((entry) => entry.type === "turn-summary");
      assert.ok(summary);
      const out = h.render(summary);
      assert.match(out, /▸ 1 thought, 1 read/);
      assert.match(out, /ctrl\+o to expand/);
      const live = h.entries.find((entry) => entry.type === "turn-summary-live");
      assert.ok(live);
      assert.equal(h.render(live), "", "stale live row is skipped on rebuild");
    },
  ],
];

let failed = 0;
for (const [name, run] of tests) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL - ${name}\n${error instanceof Error ? error.message : error}`);
  }
}
if (failed > 0) process.exit(1);
console.log(`\n${tests.length - failed}/${tests.length} passed`);
