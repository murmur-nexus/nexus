// The history line formatter (6a288b85), pure.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardLogEntry } from "../src/transit/board/index.js";
import { formatHistoryLine } from "../src/transit/intervene/history.js";

const T = Date.UTC(2026, 9, 29, 12, 0, 0);

test("formatHistoryLine: the message's further lines follow, indented 10 spaces", () => {
  const entry: BoardLogEntry = {
    hash: "0123456789abcdef0123456789abcdef01234567",
    author: "robin via nexus transit mv",
    email: "nexus-transit@localhost",
    at: T,
    message: "mv (robin via nexus transit mv): card 3 moved Inbox→Next\n\nAlso carries board changes another writer made and had not committed yet (usually a tick in progress).",
  };
  assert.deepEqual(formatHistoryLine(entry), [
    "01234567  2026-10-29 12:00:00 UTC  robin via nexus transit mv  mv (robin via nexus transit mv): card 3 moved Inbox→Next",
    "          Also carries board changes another writer made and had not committed yet (usually a tick in progress).",
  ]);
  assert.equal(formatHistoryLine({ ...entry, author: "x\x1b[2Jy", message: "one" })[0], "01234567  2026-10-29 12:00:00 UTC  xy  one");
});
