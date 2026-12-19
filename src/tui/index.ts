export { Terminal }       from "./terminal.js";
export type { InputHandler, ReplyListener } from "./terminal.js";

export { TUI, RESIZE_SETTLE_MS } from "./tui.js";
export type { Component, Focusable, ImagePlacement, QueryChannel } from "./tui.js";

export { parseTerminalReply } from "./terminalReplies.js";
export type { TerminalReply } from "./terminalReplies.js";

export {
  parseKey,
  matchesKey,
  splitKeySequences,
  incompleteEscapeStart,
  KeyDecoder,
  PASTE_START,
  PASTE_END,
  ESCAPE_TIMEOUT_MS,
  MAX_HELD_ESCAPE,
  MAX_HELD_STRING,
} from "./keys.js";
export type { KeyEvent, MouseEvent } from "./keys.js";

export { visibleWidth, cellWidth, stripAnsi, truncateToWidth, wrapRanges, wrapTextWithAnsi, wrapStyled, padToWidth, sliceColumns, wrapCodeLine, CODE_LABEL, CODE_BAR, CODE_WRAP } from "./utils.js";
export type { WrapRange } from "./utils.js";

export {
  computeDiff,
  composeFrame,
  buildPatchSequence,
  trimHistory,
  clampScrollTop,
  scrollPageUp,
  scrollPageDown,
  scrollIndicator,
  MAX_HISTORY_ROWS,
  mapRowBetweenLayouts,
  wheelStep,
  WHEEL_FAST_LINES,
  WHEEL_SPARSE_MS,
} from "./screen.js";

export {
  openDebugLog,
  debugSinks,
  setDebugSinks,
  debugLogPath,
  describeEvents,
  formatReadLine,
  formatHeldLine,
  formatTimeoutLine,
  formatFrameLine,
} from "./debugLog.js";
export type { DebugSink, FrameTiming } from "./debugLog.js";

export { Input, layoutRows } from "./components/Input.js";
export type { InputRow, InputHistorySource } from "./components/Input.js";
