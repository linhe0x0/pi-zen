/**
 * Turn Summary — collapse each turn's thinking and tool activity into one line.
 *
 * Pi renders every thinking block and every tool call as its own rows. This
 * extension hides all of them and renders one collapsible summary per turn
 * instead, for example:
 *
 *   ▸ 14 commands, 10 edits, 35 thoughts, 11 reads, 10 tools
 *
 * A finished item joins the counts; whatever is still in progress shows as an
 * active row below the summary instead. A streaming thought shows its latest
 * line with pi's spinner as a dim preview; a running tool gets its own row
 * after a 500ms
 * debounce, so fast calls never flash for a split second. The tool row reuses
 * the captured native tool renderers, so it looks the way pi draws a running
 * call. Collapsed it shows just the call line, separated from the summary by
 * a blank line, so the transcript shifts by at most two lines as calls start
 * and finish; expanded it adds the partial output and elapsed timer:
 *
 *   ▸ 3 reads
 *   $ npm test
 *
 * A turn region spans all thinking blocks and tool calls since the last
 * assistant text. Assistant text is a hard boundary: it always renders as its
 * own message and never merges. Clicking the summary line (fullscreen mode) or
 * pressing ctrl+e expands the captured details inline.
 *
 * How it works:
 * - pi.registerToolRenderer() makes every tool row render zero lines. Tools
 *   in NATIVE_TOOLS (subagent) pass straight through instead: pi renders
 *   their cards natively and they stay out of the counts and live rows.
 * - ctx.ui.setHiddenThinkingLabel("") plus the built-in `hideThinkingBlock`
 *   setting makes assistant thinking blocks render nothing.
 * - The summary appears live: the first event of a region appends a
 *   "turn-summary-live" placeholder entry whose renderer draws the completed
 *   counts plus the active rows (streaming thought, running tools) from
 *   module state, so the display updates as events arrive. The line looks
 *   exactly like the persisted summary — all progress lives in the active
 *   rows below it.
 * - At a boundary (assistant text starts streaming, a user message starts, or
 *   the agent run ends) the live row freezes into the final summary in place,
 *   and a persisted "turn-summary" entry is written for session rebuilds.
 *   The copy stays invisible while the session is live, so the summary never
 *   renders twice and the live entry never becomes an empty spacer row.
 *   Extensions receive events before the TUI renders, so the persisted entry
 *   is spliced in before the assistant text component.
 * - Placeholder entries render nothing when rebuilt (resume, reload), so only
 *   the final persisted summaries show.
 * - The custom entry renderer draws the summary; entries persist, so rebuilt
 *   sessions (resume, fork, compaction reload) show the same summaries.
 *
 * Notes:
 * - Requires `hideThinkingBlock: true` in settings.json (or ctrl+t) so native
 *   thinking rows stay hidden.
 * - Ambient copies loaded into subagent runner processes (PI_SUBAGENT_CHILD=1)
 *   register nothing and stay inert.
 * - Overrides any other extension's tool renderers (this resolver ignores
 *   next()).
 * - Click-to-expand requires fullscreen mode (pi's default); ctrl+e toggles
 *   all summaries everywhere.
 *
 * Usage: drop this file in ~/.pi/agent/extensions/ (auto-discovered) and run
 * /reload, or test with `pi -e ./src/pi-zen.ts`.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Box, Container, MouseRegion, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";

// ============================================================================
// Data model (persisted as the custom entry's `data`)
// ============================================================================

type Bucket = "commands" | "edits" | "thoughts" | "reads" | "tools";

const BUCKET_ORDER: readonly Bucket[] = ["commands", "edits", "thoughts", "reads", "tools"];

const BUCKET_LABELS: Record<Bucket, string> = {
  commands: "commands",
  edits: "edits",
  thoughts: "thoughts",
  reads: "reads",
  tools: "tools",
};

interface ToolItem {
  kind: "tool";
  tool: string;
  bucket: Bucket;
  label: string;
  isError?: boolean;
  durationMs?: number;
  /** Sanitized call arguments, for native-style rendering when expanded. */
  args?: Record<string, unknown>;
  /** Tool-specific result details (diff and so on), size-capped. */
  details?: unknown;
  /** Truncated plain-text result, for a native-style output preview. */
  result?: string;
}

interface ThoughtItem {
  kind: "thought";
  text: string;
}

type SummaryItem = ToolItem | ThoughtItem;

interface TurnSummaryData {
  counts: Record<Bucket, number>;
  items: SummaryItem[];
}

/** The persisted thought preview is one width-truncated line when expanded. */
const MAX_THOUGHT_PREVIEW_CHARS = 300;
const MAX_LABEL_CHARS = 160;

function emptyCounts(): Record<Bucket, number> {
  return { commands: 0, edits: 0, thoughts: 0, reads: 0, tools: 0 };
}

/** Tools whose cards pi renders natively; never folded into a summary. */
const NATIVE_TOOLS = new Set<string>(["subagent"]);

function bucketOf(toolName: string): Bucket {
  if (toolName === "bash" || toolName === "powershell") return "commands";
  if (toolName === "edit" || toolName === "write") return "edits";
  if (toolName === "read" || toolName === "find" || toolName === "grep" || toolName === "ls") return "reads";
  return "tools";
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_CHARS);
}

function describeTool(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const record = args as Record<string, unknown>;
  if (typeof record.path === "string" && record.path.trim()) return oneLine(record.path);
  if (typeof record.command === "string" && record.command.trim()) return oneLine(record.command);
  if (typeof record.pattern === "string" && record.pattern.trim()) return oneLine(record.pattern);
  if (typeof record.url === "string" && record.url.trim()) return oneLine(record.url);
  for (const value of Object.values(record)) {
    if (typeof value === "string" && value.trim()) return oneLine(value);
  }
  return "";
}

const MAX_ARGS_CHARS = 4000;
const MAX_RESULT_CHARS = 1500;

function sanitizeArgs(args: unknown): Record<string, unknown> | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    out[key] = typeof value === "string" && value.length > 400 ? `${value.slice(0, 400)}…` : value;
  }
  try {
    if (JSON.stringify(out).length > MAX_ARGS_CHARS) return undefined;
  } catch {
    return undefined;
  }
  return out;
}

function sanitizeDetails(details: unknown): unknown {
  if (typeof details !== "object" || details === null) return undefined;
  try {
    if (JSON.stringify(details).length > MAX_ARGS_CHARS) return undefined;
  } catch {
    return undefined;
  }
  return details;
}

function resultText(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const text = content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (!text) return undefined;
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…` : text;
}

function plural(label: string, count: number): string {
  return count === 1 ? label.replace(/s$/, "") : label;
}

// ============================================================================
// Region tracking
// ============================================================================

let region: TurnSummaryData = { counts: emptyCounts(), items: [] };
/** Content index where the current message's trailing thinking run starts. */
let msgRunStart = -1;
/** The open thought item of the current region; rebuilt from the trailing run. */
let openThought: ThoughtItem | undefined;
/** Whether the current assistant message already triggered a text-boundary flush. */
let msgHasText = false;
/** A tool call shows as its own live line only after running this long. */
const CURRENT_TOOL_DELAY_MS = 500;

interface RunningTool {
  item: ToolItem;
  startedAt: number;
  shown: boolean;
  timer: ReturnType<typeof setTimeout>;
  /** Most recent partial result from tool_execution_update, if the tool streams. */
  lastPartial?: unknown;
  /** Persistent native-style row; created on first render after the debounce. */
  block?: RunningToolBlock;
}

/** Tools in flight, by call id, in start order. */
const runningTools = new Map<string, RunningTool>();
/** The placeholder entry hosting the live summary line for the current region. */
let liveEntry: object | undefined;
/** True between appending the placeholder entry and its first render binding it. */
let awaitingLiveBind = false;

function hasText(message: AssistantMessage): boolean {
  return message.content.some((content) => content.type === "text" && content.text.trim().length > 0);
}

/**
 * Rebuild the open thought from the message's trailing thinking run. Providers
 * stream thinking as many small blocks and consolidate them mid-stream, so the
 * run's text is recomputed from the current content instead of appended.
 * Consecutive thinking blocks form one thought; a non-thinking block closes it.
 * A thought counts toward the summary only once its run closes; while it
 * streams it shows as the active line instead.
 */
function syncThinking(message: AssistantMessage): void {
  let runStart = message.content.length;
  while (runStart > 0 && message.content[runStart - 1].type === "thinking") runStart--;

  let text = "";
  for (let i = runStart; i < message.content.length; i++) {
    const block = (message.content[i] as { thinking: string }).thinking;
    if (block.trim().length === 0) continue;
    if (text && !/\s$/.test(text) && !/^\s/.test(block)) text += " ";
    text += block;
  }

  if (text.length === 0) {
    // The run ended or is empty; the next thinking block starts a new thought.
    closeThought();
    return;
  }
  if (openThought !== undefined && msgRunStart !== runStart) openThought = undefined;
  if (openThought === undefined) {
    openThought = { kind: "thought", text: "" };
    msgRunStart = runStart;
  }
  openThought.text = text;
}

/** Counts the streaming thought into the summary; it leaves the active line. */
function closeThought(): void {
  if (openThought === undefined) return;
  region.counts.thoughts++;
  region.items.push({ kind: "thought", text: openThought.text.slice(0, MAX_THOUGHT_PREVIEW_CHARS) });
  openThought = undefined;
  msgRunStart = -1;
}

function regionHasActivity(): boolean {
  return BUCKET_ORDER.some((bucket) => region.counts[bucket] > 0);
}

function shownRunningTools(): RunningTool[] {
  const shown: RunningTool[] = [];
  for (const running of runningTools.values()) {
    if (running.shown) shown.push(running);
  }
  return shown;
}

/** Cheap content signature, so the live expanded row rebuilds on change. */
function regionRevision(): number {
  let revision = region.items.length * 7 + shownRunningTools().length * 11 + (openThought?.text.length ?? 0);
  for (const item of region.items) {
    revision += item.kind === "thought" ? item.text.length : item.label.length + (item.result?.length ?? 0);
  }
  return revision;
}

/**
 * Append the placeholder entry that hosts the live summary line once the
 * region has activity. The row is only created at positions where it can sit
 * correctly: while a message with visible text is still streaming, a new row
 * would be spliced above that text, so those regions stay flush-only.
 */
function ensureLiveRow(pi: ExtensionAPI): void {
  if (liveEntry !== undefined || awaitingLiveBind) return;
  if (!regionHasActivity() && openThought === undefined && runningTools.size === 0) return;
  awaitingLiveBind = true;
  pi.appendEntry("turn-summary-live", { live: true });
}

/** Frozen summaries of flushed regions, keyed by their live entry object. */
const frozenLive = new Map<object, TurnSummaryData>();
/** Frozen region whose live row has not rendered yet; it freezes on bind. */
let pendingFrozen: TurnSummaryData | undefined;
/** True between appending the persisted copy and its invisible live add. */
let expectingPersistedAdd = false;

function flushRegion(pi: ExtensionAPI): void {
  closeThought();
  const frozen = region;
  region = { counts: emptyCounts(), items: [] };
  msgRunStart = -1;
  openThought = undefined;
  if (!BUCKET_ORDER.some((bucket) => frozen.counts[bucket] > 0)) {
    liveEntry = undefined;
    awaitingLiveBind = false;
    return;
  }
  // The persisted copy exists for session rebuilds; in the live session the
  // frozen live row below renders the summary, so the copy stays hidden.
  // Hiding it also keeps the host's entry spacing unchanged: the live entry
  // never turns into an empty placeholder row.
  expectingPersistedAdd = true;
  pi.appendEntry<TurnSummaryData>("turn-summary", frozen);
  if (liveEntry !== undefined) {
    frozenLive.set(liveEntry, frozen);
    liveEntry = undefined;
    awaitingLiveBind = false;
  } else if (awaitingLiveBind) {
    // The row has not rendered yet; it freezes when it binds.
    pendingFrozen = frozen;
  } else {
    liveEntry = undefined;
    awaitingLiveBind = false;
  }
}

function resetRegionState(): void {
  region = { counts: emptyCounts(), items: [] };
  msgRunStart = -1;
  openThought = undefined;
  msgHasText = false;
  for (const running of runningTools.values()) {
    clearTimeout(running.timer);
    running.block?.dispose();
  }
  runningTools.clear();
  liveEntry = undefined;
}

// ============================================================================
// Rendering
// ============================================================================

const COLLAPSED_ICON = "▸";
const EXPANDED_ICON = "▾";

/** Same animation as pi's working indicator (pi-tui Loader defaults). */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 80;

function spinnerFrame(): string {
  return SPINNER_FRAMES[Math.floor((Date.now() / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length)] ?? "";
}
function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** One live line for a tool still running, used when no native renderer is captured. */
function currentToolLine(running: RunningTool, theme: Theme): string {
  const label = running.item.label ? ` ${running.item.label}` : "";
  const elapsed = formatDuration(Date.now() - running.startedAt);
  return `  ${theme.fg("accent", spinnerFrame())} ${theme.fg("muted", running.item.tool)}${theme.fg("toolOutput", label)}${theme.fg("dim", ` · ${elapsed}`)}`;
}

/** The streaming thought as a one-line preview; "" when no thought is open. */
function activeThoughtLine(theme: Theme, width: number): string {
  if (openThought === undefined) return "";
  const lines = openThought.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const flat = lines[lines.length - 1] ?? "";
  const line = `  ${theme.fg("accent", spinnerFrame())} ${theme.italic(theme.fg("thinkingText", flat))}`;
  return truncateToWidth(line, Math.max(width - 2, 20), "…");
}

function buildSummaryLine(data: TurnSummaryData, expanded: boolean, theme: Theme, hint: string): string {
  const parts: string[] = [];
  for (const bucket of BUCKET_ORDER) {
    const count = data.counts[bucket];
    if (count === 0) continue;
    parts.push(`${String(count)} ${plural(BUCKET_LABELS[bucket], count)}`);
  }
  if (parts.length === 0) return "";
  const icon = theme.fg("dim", expanded ? EXPANDED_ICON : COLLAPSED_ICON);
  let line = `${icon} ${theme.fg("dim", parts.join(", "))}`;
  if (!expanded && hint) {
    line += theme.fg("dim", `  ${hint}`);
  }
  return line;
}

/**
 * Native renderers captured from next() before hiding them, so the expanded
 * view can draw tool rows exactly the way pi would.
 */
const nativeRenderers = new Map<string, ToolRenderers | undefined>();

interface SummaryToolRenderContext {
  args: Record<string, unknown>;
  toolCallId: string;
  invalidate: () => void;
  lastComponent: Component | undefined;
  state: Record<string, unknown>;
  cwd: string;
  executionStarted: boolean;
  argsComplete: boolean;
  isPartial: boolean;
  expanded: boolean;
  showImages: boolean;
  isError: boolean;
  durationMs?: number;
  outputPad: number;
  keyText: (keybinding: string) => string;
  keyHint: (keybinding: string, description: string) => string;
}

function buildToolBlock(item: ToolItem, theme: Theme): Component {
  const renderers = nativeRenderers.get(item.tool);
  // Old sessions persisted entries without args; native renderCall would
  // render "..." for the missing arguments, so fall back to the plain line.
  if (!renderers?.renderCall || item.args === undefined) {
    const marker = item.isError ? theme.fg("error", "\u2717") : theme.fg("muted", item.tool);
    const label = item.label ? ` ${theme.fg("toolOutput", item.label)}` : "";
    const duration = item.durationMs !== undefined ? theme.fg("dim", ` \u00b7 ${formatDuration(item.durationMs)}`) : "";
    return new Text(`  ${marker}${label}${duration}`, 1, 0);
  }

  const context: SummaryToolRenderContext = {
    args: item.args,
    toolCallId: `turn-summary-${item.tool}`,
    invalidate: () => {},
    lastComponent: undefined,
    state: {},
    cwd: process.cwd(),
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: true,
    showImages: false,
    isError: item.isError ?? false,
    durationMs: item.durationMs,
    outputPad: 1,
    keyText: () => "",
    keyHint: () => "",
  };
  const box = new Box(1, 1, (text) => theme.bg(item.isError ? "toolErrorBg" : "toolSuccessBg", text));
  let callComponent: Component | undefined;
  try {
    callComponent = renderers.renderCall(item.args, theme, context as never);
  } catch {
    callComponent = undefined;
  }
  box.addChild(callComponent ?? new Text(theme.fg("muted", item.tool), 0, 0));
  if (item.result !== undefined && renderers.renderResult) {
    try {
      const resultComponent = renderers.renderResult(
        { content: [{ type: "text", text: item.result }] } as never,
        { expanded: false, isPartial: false },
        theme,
        context as never,
      );
      if (resultComponent) box.addChild(resultComponent);
    } catch {}
  }
  return box;
}

function hasNativeCallRenderer(item: ToolItem): boolean {
  const renderers = nativeRenderers.get(item.tool);
  return renderers?.renderCall !== undefined && item.args !== undefined;
}

function blockFor(running: RunningTool, theme: Theme): RunningToolBlock {
  if (!running.block) running.block = new RunningToolBlock(running, theme);
  return running.block;
}

/**
 * Live row for one running tool, drawn the way pi draws a running call: the
 * captured native renderers inside a pending-background box, mirroring
 * ToolExecutionComponent's updateDisplay. The render context persists across
 * renders so renderer state (like the partial-result timer) survives; it is
 * rebuilt only when a renderer invalidates or new input arrives.
 *
 * The box has no vertical padding and the collapsed view draws only the call
 * line, so the transcript shifts by a single line when the row appears and
 * when it merges back into the counts. The expanded view adds the partial
 * output and elapsed timer.
 */
class RunningToolBlock implements Component {
  private readonly box: Box;
  private readonly fallback = new Text("", 1, 0);
  private readonly running: RunningTool;
  private readonly theme: Theme;
  private callComponent: Component | undefined;
  private resultComponent: Component | undefined;
  private expanded = false;
  private state: Record<string, unknown> = {};

  constructor(running: RunningTool, theme: Theme) {
    this.running = running;
    this.theme = theme;
    // Native renderers measure elapsed time from state.startedAt; seed it
    // with the real start so the debounce delay is not counted.
    this.state.startedAt = running.startedAt;
    this.box = new Box(1, 0, (text) => theme.bg("toolPendingBg", text));
    this.updateDisplay();
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return;
    this.expanded = expanded;
    this.updateDisplay();
  }

  /** Clears renderer-owned timers (the native elapsed-time interval). */
  dispose(): void {
    const interval = this.state.interval;
    if (interval !== undefined) clearInterval(interval as ReturnType<typeof setTimeout>);
  }

  invalidate(): void {
    this.updateDisplay();
  }

  private updateDisplay(): void {
    const item = this.running.item;
    if (!hasNativeCallRenderer(item)) {
      this.fallback.setText(currentToolLine(this.running, this.theme));
      return;
    }
    const args = item.args as Record<string, unknown>;
    const renderers = nativeRenderers.get(item.tool);
    const context = (lastComponent: Component | undefined): SummaryToolRenderContext => ({
      args,
      toolCallId: `turn-summary-live-${item.tool}`,
      invalidate: () => this.invalidate(),
      lastComponent,
      state: this.state,
      cwd: process.cwd(),
      executionStarted: true,
      argsComplete: true,
      isPartial: true,
      expanded: this.expanded,
      showImages: false,
      isError: false,
      durationMs: undefined,
      outputPad: 1,
      keyText: () => "",
      keyHint: () => "",
    });
    this.box.clear();
    try {
      this.callComponent = renderers!.renderCall!(args, this.theme, context(this.callComponent) as never);
    } catch {
      this.callComponent = undefined;
    }
    this.box.addChild(this.callComponent ?? new Text(this.theme.fg("muted", item.tool), 0, 0));
    if (this.expanded && this.running.lastPartial !== undefined && renderers!.renderResult) {
      try {
        this.resultComponent = renderers!.renderResult!(
          this.running.lastPartial as never,
          { expanded: this.expanded, isPartial: true },
          this.theme,
          context(this.resultComponent) as never,
        );
      } catch {
        this.resultComponent = undefined;
      }
      if (this.resultComponent) this.box.addChild(this.resultComponent);
    }
  }

  render(width: number): readonly string[] {
    if (!hasNativeCallRenderer(this.running.item)) {
      this.fallback.setText(currentToolLine(this.running, this.theme));
      return this.fallback.render(width);
    }
    return this.box.render(width);
  }
}

function buildExpandedChildren(
  data: TurnSummaryData,
  theme: Theme,
  width: number,
  runningItems: RunningTool[],
): Component[] {
  const children: Component[] = [new Text(buildSummaryLine(data, true, theme, ""), 1, 0)];
  for (const item of data.items) {
    children.push(new Spacer(1));
    // Thinking stays collapsed to a one-line preview: long, low-value to read
    // back, but enough to recall what the turn was about.
    if (item.kind === "thought") {
      const flat = item.text.replace(/\s+/g, " ").trim();
      // pi renders hidden thinking placeholders as italic thinkingText
      // (see AssistantMessageComponent's hidden-thinking label).
      const line = `  ${theme.fg("dim", "·")} ${theme.italic(theme.fg("thinkingText", flat))}`;
      children.push(new Text(truncateToWidth(line, Math.max(width - 2, 20), "…"), 0, 0));
      continue;
    }
    children.push(buildToolBlock(item, theme));
  }
  for (const running of runningItems) {
    children.push(new Spacer(1));
    children.push(blockFor(running, theme));
  }
  return children;
}

/** Per-entry click expansion state. Keyed by entry object (stable per row). */
const localExpanded = new WeakMap<object, boolean>();
/** Click expansion state of a live or frozen live row. */
const localExpandedLive = new WeakMap<object, boolean>();

/** Zero-height component used to suppress native tool rows. */
const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate: () => {},
};

/**
 * Stateful component: render() rebuilds its text every frame, so toggling the
 * local expanded flag takes effect on the next render without the host
 * rebuilding the entry row.
 */
class TurnSummaryComponent implements Component {
  private readonly inner = new Text("", 1, 0);
  private readonly container = new Container();
  private readonly entry: object;
  private readonly data: TurnSummaryData;
  private readonly theme: Theme;
  private readonly globalExpanded: boolean;
  private readonly hint: string;
  private builtKey = "";

  constructor(entry: object, data: TurnSummaryData, theme: Theme, globalExpanded: boolean, hint: string) {
    this.entry = entry;
    this.data = data;
    this.theme = theme;
    this.globalExpanded = globalExpanded;
    this.hint = hint;
  }

  render(width: number): readonly string[] {
    const expanded = this.globalExpanded || (localExpanded.get(this.entry) ?? false);
    if (!expanded) {
      this.inner.setText(buildSummaryLine(this.data, false, this.theme, this.hint));
      return this.inner.render(width);
    }
    const key = `${width}`;
    if (this.builtKey !== key) {
      this.container.clear();
      for (const child of buildExpandedChildren(this.data, this.theme, width, [])) this.container.addChild(child);
      this.builtKey = key;
    }
    return this.container.render(width);
  }

  invalidate(): void {
    this.inner.invalidate();
    this.container.invalidate();
  }
}

/**
 * Live summary row: unlike TurnSummaryComponent it reads the in-progress
 * region from module state on every frame, so counts update as events arrive.
 * Once the region is flushed (or on rebuild) the row renders nothing.
 */
class LiveSummaryComponent implements Component {
  private readonly inner = new Text("", 1, 0);
  private readonly activeThought = new Text("", 0, 0);
  private readonly gap = new Spacer(1);
  private readonly collapsed = new Container();
  private readonly container = new Container();
  private readonly entry: object;
  private readonly theme: Theme;
  private readonly globalExpanded: boolean;
  private readonly hint: string;
  private builtKey = "";

  constructor(entry: object, theme: Theme, globalExpanded: boolean, hint: string) {
    this.entry = entry;
    this.theme = theme;
    this.globalExpanded = globalExpanded;
    this.hint = hint;
  }

  render(width: number): readonly string[] {
    const frozen = frozenLive.get(this.entry);
    if (frozen !== undefined) {
      // The region flushed: the row freezes into the summary in place, so
      // the transcript spacing around it never changes.
      const expanded = this.globalExpanded || (localExpandedLive.get(this.entry) ?? false);
      if (!expanded) {
        this.inner.setText(buildSummaryLine(frozen, false, this.theme, this.hint));
        return this.inner.render(width);
      }
      const key = `frozen:${width}`;
      if (this.builtKey !== key) {
        this.container.clear();
        for (const child of buildExpandedChildren(frozen, this.theme, width, [])) this.container.addChild(child);
        this.builtKey = key;
      }
      return this.container.render(width);
    }
    if (liveEntry !== this.entry) return [];
    const expanded = this.globalExpanded || (localExpandedLive.get(this.entry) ?? false);
    const thoughtLine = activeThoughtLine(this.theme, width);
    const running = shownRunningTools().map((item) => {
      const block = blockFor(item, this.theme);
      block.setExpanded(expanded);
      return block;
    });
    if (!expanded) {
      this.collapsed.clear();
      let hasContent = false;
      const summary = buildSummaryLine(region, false, this.theme, this.hint);
      if (summary) {
        this.inner.setText(summary);
        this.collapsed.addChild(this.inner);
        hasContent = true;
      }
      if (thoughtLine) {
        if (hasContent) this.collapsed.addChild(this.gap);
        this.activeThought.setText(thoughtLine);
        this.collapsed.addChild(this.activeThought);
        hasContent = true;
      }
      for (const block of running) {
        if (hasContent) this.collapsed.addChild(this.gap);
        this.collapsed.addChild(block);
        hasContent = true;
      }
      return this.collapsed.render(width);
    }
    // Rebuild while content changes so the expanded view stays live.
    const key = `${width}:${regionRevision()}`;
    if (this.builtKey !== key) {
      this.container.clear();
      for (const child of buildExpandedChildren(region, this.theme, width, shownRunningTools()))
        this.container.addChild(child);
      if (thoughtLine) this.container.addChild(this.activeThought);
      this.builtKey = key;
    }
    // Updated every frame so the thought's spinner animates between rebuilds.
    this.activeThought.setText(thoughtLine);
    return this.container.render(width);
  }

  invalidate(): void {
    this.inner.invalidate();
    this.activeThought.invalidate();
    this.collapsed.invalidate();
    this.container.invalidate();
  }
}

// ============================================================================
// Extension entry point
// ============================================================================

export default function turnSummaryExtension(pi: ExtensionAPI): void {
  // Ambient copies load into background subagent children (the detached
  // runner process). The transcript there is never drawn, so register
  // nothing; PI_SUBAGENT_CHILD is pi-subagents' own marker for this.
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  // Hidden thinking must render nothing, not the default "Thinking..." label.
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setHiddenThinkingLabel("");
    resetRegionState();
    frozenLive.clear();
    pendingFrozen = undefined;
    awaitingLiveBind = false;
    expectingPersistedAdd = false;
    if (pi.getSettings().hideThinkingBlock === false) {
      ctx.ui.notify(
        'turn-summary: set "hideThinkingBlock": true in settings.json (or press ctrl+t) so thinking rows stay hidden.',
        "warning",
      );
    }
  });

  // Hide every native tool row: self shell + empty renderers = zero lines.
  // The native renderers are captured first, so the expanded summary view can
  // draw each tool row the way pi would have. NATIVE_TOOLS skip the capture
  // and return the resolver chain unchanged, so pi draws their cards natively.
  pi.registerToolRenderer((toolName, next) => {
    if (NATIVE_TOOLS.has(toolName)) return next();
    if (!nativeRenderers.has(toolName)) {
      try {
        nativeRenderers.set(toolName, next());
      } catch {
        nativeRenderers.set(toolName, undefined);
      }
    }
    return {
      renderShell: "self",
      renderCall: () => EMPTY_COMPONENT,
      renderResult: () => EMPTY_COMPONENT,
    };
  });

  pi.on("agent_start", () => {
    resetRegionState();
  });

  // Hard boundary: a new user prompt (steer/follow-up mid-run).
  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") {
      // message_update events may deliver fresh message objects per delta, so
      // per-message accounting state lives here, keyed by lifecycle only.
      msgRunStart = -1;
      openThought = undefined;
      msgHasText = false;
    } else if (event.message.role === "user") {
      flushRegion(pi);
    }
  });

  pi.on("message_update", (event) => {
    const message = event.message;
    if (message.role !== "assistant" || msgHasText) return;
    syncThinking(message);
    if (hasText(message)) {
      // Boundary: assistant text starts streaming. Extensions receive this
      // event before the TUI renders the update, so the flushed entry is
      // spliced in right before the streaming text component.
      flushRegion(pi);
      msgHasText = true;
    } else {
      // Thinking is streaming: count it live.
      ensureLiveRow(pi);
    }
  });

  // Rebuild the trailing thought from the final, consolidated content, then
  // close the run: the next message's thinking starts a new thought.
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    syncThinking(event.message);
    closeThought();
    // While a message with visible text is still streaming, a new row would
    // be spliced above that text, so those regions stay flush-only.
    if (!msgHasText) ensureLiveRow(pi);
  });

  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId || NATIVE_TOOLS.has(event.toolName)) return;
    const item: ToolItem = {
      kind: "tool",
      tool: event.toolName,
      bucket: bucketOf(event.toolName),
      label: describeTool(event.args),
      args: sanitizeArgs(event.args),
    };
    const timer = setTimeout(() => {
      const running = runningTools.get(event.toolCallId);
      if (!running) return;
      running.shown = true;
      ensureLiveRow(pi);
    }, CURRENT_TOOL_DELAY_MS);
    runningTools.set(event.toolCallId, { item, startedAt: Date.now(), shown: false, timer });
    ensureLiveRow(pi);
  });

  pi.on("tool_execution_update", (event) => {
    if (event.parentToolCallId || NATIVE_TOOLS.has(event.toolName)) return;
    const running = runningTools.get(event.toolCallId);
    if (!running) return;
    running.lastPartial = event.partialResult;
    running.block?.invalidate();
  });

  pi.on("tool_execution_end", (event) => {
    if (event.parentToolCallId || NATIVE_TOOLS.has(event.toolName)) return;
    const running = runningTools.get(event.toolCallId);
    if (!running) return;
    clearTimeout(running.timer);
    running.block?.dispose();
    runningTools.delete(event.toolCallId);
    const item = running.item;
    if (event.isError) item.isError = true;
    if (typeof event.durationMs === "number") item.durationMs = event.durationMs;
    item.details = sanitizeDetails(event.result?.details);
    item.result = resultText(event.result);
    region.counts[item.bucket]++;
    region.items.push(item);
    ensureLiveRow(pi);
  });

  // A run that ends without assistant text (or with trailing tools) still
  // owes its summary.
  pi.on("agent_end", () => {
    flushRegion(pi);
    resetRegionState();
  });

  pi.registerEntryRenderer<TurnSummaryData>("turn-summary", (entry, options, theme) => {
    if (expectingPersistedAdd) {
      // Live append: the frozen live row already renders this summary; this
      // copy is for session rebuilds only.
      expectingPersistedAdd = false;
      return undefined;
    }
    const data = entry.data;
    if (!data || typeof data !== "object" || !data.counts || !Array.isArray(data.items)) return undefined;
    if (!localExpanded.has(entry)) localExpanded.set(entry, false);
    const hint = options.keyHint("app.tools.expand", "to expand");
    const component = new TurnSummaryComponent(entry, data, theme, options.expanded, hint);
    return new MouseRegion(component, (event) => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      localExpanded.set(entry, !(localExpanded.get(entry) ?? false));
      // Returning handled makes the TUI request a render; the component
      // reads the new state on the next frame.
      return { handled: true };
    });
  });

  // The live summary row: appended at the first event of a region, updated
  // in place from module state, invisible after the region is flushed.
  pi.registerEntryRenderer<{ live: boolean }>("turn-summary-live", (entry, options, theme) => {
    if (liveEntry === undefined && awaitingLiveBind) {
      liveEntry = entry;
      awaitingLiveBind = false;
      if (pendingFrozen !== undefined) {
        // The region flushed before this row ever rendered; it comes up
        // frozen instead of live.
        frozenLive.set(liveEntry, pendingFrozen);
        pendingFrozen = undefined;
      }
    }
    if (entry !== liveEntry && !frozenLive.has(entry)) return undefined;
    const hint = options.keyHint("app.tools.expand", "to expand");
    const component = new LiveSummaryComponent(entry, theme, options.expanded, hint);
    return new MouseRegion(component, (event) => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      localExpandedLive.set(entry, !(localExpandedLive.get(entry) ?? false));
      return { handled: true };
    });
  });
}
