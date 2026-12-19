// tool-browser's transcript rows, one per call, from the `data` mur sends (or the
// `<action>: …` summary), every page-derived string sanitised; and its working-line
// phrases, worded from the call's input.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { classifyToolArtifact, presentToolCall, renderToolArtifact } from "../src/components/toolRegistry.js";
import { stripAnsi } from "../src/tui/index.js";
import { AgentTask } from "../src/components/AgentTask.js";
import { attachmentLine } from "../src/attachments.js";
import type { AttachmentRef } from "../src/attachments.js";
import type { DisplayItem } from "../src/state.js";

const SRC = "tool-browser";

function rows(summary: string, width = 120): string[] {
  return renderToolArtifact(SRC, summary, width).map((l) => stripAnsi(l));
}

/** The bullet's text, past `  · `. */
function bullet(summary: string, width = 120): string {
  return rows(summary, width)[0].replace(/^ {2}· /, "");
}

/** The continuation lines' text, past their four-space indent. */
function more(summary: string, width = 120): string[] {
  return rows(summary, width).slice(1).map((l) => l.replace(/^ {4}/, ""));
}

const SNAPSHOT = `page: Fixture Page — http://127.0.0.1:8000/
- heading "waiting" [level=1] [ref=e1]
- button "Save" [ref=e2]
- paragraph [ref=e3]
  - text "Name" [ref=e4]
  - textbox "Name" [value="Ada"] [ref=e5]`;

describe("rows", () => {
  test("snapshot: the page read, with its title, URL and node count", () => {
    assert.equal(bullet(SNAPSHOT), 'Read the page "Fixture Page" — http://127.0.0.1:8000/ (5 lines)');
    assert.deepEqual(more(SNAPSHOT), []);
  });

  test("snapshot with an empty title, still loading, cut", () => {
    const s = `page:  — file:///w/index.html\n- button "Go" [ref=e1]\npage still loading after 30 s\n… cut at 20000 characters; pass ref to snapshot one part`;
    assert.equal(bullet(s), "Read the page file:///w/index.html (1 line)");
    assert.deepEqual(more(s), ["page still loading after 30 s", "… cut at 20000 characters; pass ref to snapshot one part"]);
  });


  test("change summary: changed lines, up to five, then the count of the rest, then title, dialog and console", () => {
    const diff = Array.from({ length: 7 }, (_, i) => `${i % 2 ? "+" : "-"} - text "line ${i}" [ref=e${i}]`);
    const s = [`title: Saved`, "changed: +3 -4 lines", ...diff, `dialog: alert "hi" (dismissed)`, "console: 1 new error(s); call console"].join("\n");
    assert.equal(bullet(s), "Changed the page (+3 -4 lines)");
    assert.deepEqual(more(s), [...diff.slice(0, 5), "… (2 more lines)", "title: Saved", `dialog: alert "hi" (dismissed)`, "console: 1 new error(s); call console"]);
  });

  test("change summary with a url line: Went to", () => {
    const s = "url: http://127.0.0.1:8000/next\nchanged: +1 -1 lines\n- - heading \"a\" [ref=e1]\n+ - heading \"b\" [ref=e1]";
    assert.equal(bullet(s), "Went to http://127.0.0.1:8000/next");
    assert.deepEqual(more(s), ['- - heading "a" [ref=e1]', '+ - heading "b" [ref=e1]']);
  });

  test("no visible change, with a console note", () => {
    const s = "no visible change\nconsole: 2 new error(s); call console";
    assert.equal(bullet(s), "No visible change");
    assert.deepEqual(more(s), ["console: 2 new error(s); call console"]);
  });

  test("screenshot: the whole path, never cut", () => {
    const path = ".tool-browser/ses_0123456789abcdef0123456789abcdef/screenshot-1.png";
    const s = `saved ${path} (1280x800, 84 KB)`;
    const r = rows(s, 40);
    assert.ok(r.every((l) => l.length <= 40), JSON.stringify(r));
    assert.equal(r.map((l) => l.replace(/^ {2}· | {4}/, "")).join("").replace(/ /g, ""), `Saved a screenshot: ${path} (1280x800, 84 KB)`.replace(/ /g, ""));
    assert.equal(bullet(s), `Saved a screenshot: ${path} (1280x800, 84 KB)`);
  });

  test("console: count, errors, up to five, then the rest counted", () => {
    const entries = [
      "[error] boom (file:///w/index.html:4)",
      "[exception] Uncaught TypeError: Cannot read properties of undefined (reading 'items') (file:///w/index.html:11)",
      "[warning] w1", "[log] l1", "[info] i1", "[debug] d1",
    ];
    const s = entries.join("\n");
    assert.equal(bullet(s), "Read 6 console messages, 2 errors");
    assert.deepEqual(more(s), [...entries.slice(0, 5), "… (1 more)"]);
    assert.equal(bullet("[log] hello"), "Read 1 console message");
    assert.equal(bullet("[error] one"), "Read 1 console message, 1 error");
  });

  test("console with dropped entries", () => {
    const s = "… 12 earlier entries dropped\n[error] late";
    assert.equal(bullet(s), "Read 1 console message, 1 error");
    assert.deepEqual(more(s), ["… 12 earlier entries dropped", "[error] late"]);
  });

  test("network: failed requests", () => {
    const s = "[404] GET http://127.0.0.1:8000/missing.js\n[failed] GET http://example.invalid/app.js — net::ERR_NAME_NOT_RESOLVED";
    assert.equal(bullet(s), "2 failed requests");
    assert.deepEqual(more(s), s.split("\n"));
    assert.equal(bullet("[500] POST http://x/api"), "1 failed request");
    const many = Array.from({ length: 8 }, (_, i) => `[404] GET http://x/${i}`).join("\n");
    assert.deepEqual(more(many).slice(-1), ["… (3 more)"]);
  });

  test("the fixed answers", () => {
    assert.equal(bullet("no new console messages"), "No new console messages");
    assert.equal(bullet("no failed requests"), "No failed requests");
    assert.equal(bullet("browser closed"), "Closed the browser");
    assert.equal(bullet("nothing to go back to"), "Nothing to go back to");
  });

  test("the summary form: the action prefix is dropped", () => {
    assert.equal(bullet("open: page: Fixture Page — http://127.0.0.1:8000/"), 'Read the page "Fixture Page" — http://127.0.0.1:8000/ (0 lines)');
    assert.equal(bullet("console: [error] boom"), "Read 1 console message, 1 error");
    assert.equal(bullet("network: no failed requests"), "No failed requests");
    assert.equal(bullet("screenshot: saved .tool-browser/s/screenshot-2.png (10x10, 1 KB)"), "Saved a screenshot: .tool-browser/s/screenshot-2.png (10x10, 1 KB)");
    assert.equal(bullet("close: browser closed"), "Closed the browser");
    // A change summary's console note is not the summary form of `console`.
    assert.equal(bullet("console: 1 new error(s); call console"), "No visible change");
  });

  test("an error: the whole text, wrapped, never cut", () => {
    const s = "tool-browser: capabilities.shell.allow grants chromium, but no chromium is on PATH; install Chrome or Chromium on this host first (mur deploy run does not upload host programs)";
    const r = rows(s, 50);
    assert.ok(r.length > 1);
    assert.ok(r.every((l) => l.length <= 50));
    assert.equal(r.map((l) => l.replace(/^ {2}· | {4}/, "")).join(" ").replace(/\s+/g, " "), s);
  });

  test("page text is sanitised: escapes and control characters never reach the terminal", () => {
    const s = `page: Evil\x1b[2J\x1b]0;pwned\x07 Title — http://x/\x1b[31m\n- button "Cl\x1b[5mick\x07" [ref=e1]`;
    const raw = renderToolArtifact(SRC, s, 120);
    for (const line of raw) {
      assert.ok(!/\x1b\[(?!0m|2m)[0-9;]*[A-Za-z]/.test(line), JSON.stringify(line));
      assert.ok(!line.includes("\x07") && !line.includes("\x1b]"), JSON.stringify(line));
    }
    assert.equal(bullet(s), 'Read the page "Evil Title" — http://x/ (1 line)');

    const consoleRaw = renderToolArtifact(SRC, "[error] \x1b[2Jgone\x1b]8;;http://evil\x07link", 120).join("\n");
    assert.ok(!consoleRaw.includes("\x1b[2J") && !consoleRaw.includes("\x1b]8"));
    const errorRaw = renderToolArtifact(SRC, "tool-browser: bad \x1b[2J thing", 120).join("\n");
    assert.ok(!errorRaw.includes("\x1b[2J"));
  });

  test("classify never returns null", () => {
    for (const s of ["", SNAPSHOT, "no visible change", "garbage", "browser closed"]) {
      assert.deepEqual(classifyToolArtifact(SRC, s, null), { kind: "browser" });
    }
  });
});

// The lines tool-browser 0.2.0's README and source give for each result
// (murmur-artifacts tools/tool-browser/README.md, src/launch.rs, src/envelope.rs).
describe("tool-browser 0.2.0 result text", () => {
  const SANDBOX_OFF =
    "browser: chromium 145.0.7632.6, local, headless; Chrome sandbox off (Chrome could not start its sandbox inside this capsule's containment, which holds the browser instead)";
  const SANDBOX_ON = "browser: chromium 145.0.7632.6, local, headless; Chrome sandbox on";
  const REPLACED = "browser: the previous browser exited with 137; this is a new one and refs start again at e1";

  /** Every row's text joined back up, past the bullet and continuation indents. */
  function joined(summary: string, width: number): string {
    return rows(summary, width).map((l) => l.replace(/^ {2}· | {4}/, "")).join(" ").replace(/\s+/g, " ");
  }

  test("the sandbox-off banner is a dim continuation under the page row, whole", () => {
    const s = `${SANDBOX_OFF}\n${SNAPSHOT}`;
    assert.equal(bullet(s), 'Read the page "Fixture Page" — http://127.0.0.1:8000/ (5 lines)');
    assert.deepEqual(more(s, 400), [SANDBOX_OFF]);
    const narrow = rows(s, 60);
    assert.ok(narrow.every((l) => l.length <= 60), JSON.stringify(narrow));
    assert.ok(narrow.slice(1).every((l) => l.startsWith("    ")));
    assert.equal(narrow.slice(1).map((l) => l.trim()).join(" "), SANDBOX_OFF);
    const raw = renderToolArtifact(SRC, s, 120);
    assert.ok(raw.slice(1).every((l) => l.startsWith("    \x1b[2m")), JSON.stringify(raw));
  });

  test("the sandbox-on banner", () => {
    assert.deepEqual(more(`${SANDBOX_ON}\n${SNAPSHOT}`), [SANDBOX_ON]);
  });

  test("after a crash: the banner, then the previous-browser note, both under the row", () => {
    const s = `${SANDBOX_OFF}\n${REPLACED}\n${SNAPSHOT}`;
    assert.equal(bullet(s), 'Read the page "Fixture Page" — http://127.0.0.1:8000/ (5 lines)');
    assert.deepEqual(more(s, 400), [SANDBOX_OFF, REPLACED]);
  });

  test("a banner above an error: the error is the row, whole", () => {
    const err = "tool-browser: the call ran out of its 90 s";
    const s = `${SANDBOX_ON}\n${err}`;
    assert.equal(bullet(s), err);
    assert.deepEqual(more(s), [SANDBOX_ON]);
  });

  test("open: still loading, and the cut tail, under the page row", () => {
    const s = `${SANDBOX_OFF}\npage: Console fixture — file:///w/index.html\n- heading "hi" [level=1] [ref=e1]\npage still loading after 30 s\n… cut at 20000 characters; pass ref to snapshot one part`;
    assert.equal(bullet(s), 'Read the page "Console fixture" — file:///w/index.html (1 line)');
    assert.deepEqual(more(s, 400), [SANDBOX_OFF, "page still loading after 30 s", "… cut at 20000 characters; pass ref to snapshot one part"]);
  });

  test("the summary form of a first result names the page, not the banner", () => {
    // envelope.rs builds the summary before it prepends the banner.
    assert.equal(bullet("open: page: Console fixture — file:///w/index.html"), 'Read the page "Console fixture" — file:///w/index.html (0 lines)');
  });

  test("network entries with and without a method are counted together", () => {
    const entries = [
      "[404] GET http://127.0.0.1:8000/missing.js",
      "[failed] GET http://example.invalid/app.js — net::ERR_NAME_NOT_RESOLVED",
      "[500] http://127.0.0.1:8000/api/items",
      "[failed] http://127.0.0.1:9/x.png — net::ERR_CONNECTION_REFUSED",
    ];
    const s = entries.join("\n");
    assert.equal(bullet(s), "4 failed requests");
    assert.deepEqual(more(s), entries);
    assert.equal(bullet("[500] http://127.0.0.1:8000/api/items"), "1 failed request");
  });

  test("console: the README's error and exception lines", () => {
    const entries = [
      "[error] boom-load (http://127.0.0.1:8000/:4)",
      "[exception] Uncaught TypeError: Cannot read properties of undefined (reading 'items') (file:///w/index.html:11)",
    ];
    assert.equal(bullet(entries.join("\n")), "Read 2 console messages, 2 errors");
    assert.deepEqual(more(entries.join("\n"), 400), entries);
  });

  test("a screenshot under a 16-hex work folder, with and without the banner", () => {
    const path = ".tool-browser/0123456789abcdef/screenshot-1.png";
    const line = `saved ${path} (1280x800, 84 KB)`;
    assert.equal(bullet(line), `Saved a screenshot: ${path} (1280x800, 84 KB)`);
    assert.equal(bullet(`screenshot: ${line}`), `Saved a screenshot: ${path} (1280x800, 84 KB)`);
    assert.equal(bullet(`${SANDBOX_ON}\n${line}`), `Saved a screenshot: ${path} (1280x800, 84 KB)`);
    assert.deepEqual(more(`${SANDBOX_ON}\n${line}`), [SANDBOX_ON]);
  });

  test("a screenshot with its attachment: the Saved a screenshot row, then one image line under it", () => {
    const sha = "ab12cd34".repeat(8);
    const ref: AttachmentRef = { mediaType: "image/png", sizeBytes: 86016, sha256: sha, url: `/attachments/tsk_1/${sha}` };
    const path = ".tool-browser/0123456789abcdef/screenshot-1.png";
    const item: DisplayItem = {
      kind: "tool",
      source: SRC,
      summary: `${SANDBOX_ON}\nsaved ${path} (1280x800, 84 KB)`,
      fenceSource: null,
      outcome: undefined,
      attachments: [ref],
    };
    const lines = new AgentTask("completed", [item], {
      attachmentLine: (r, room) => attachmentLine(r, { state: "ready", path: `/h/.nexus/attachments/${sha}.png`, width: 1280, height: 800 }, "/h", room),
    })
      .render(200)
      .map(stripAnsi)
      .filter((l) => l.trim() !== "");
    assert.deepEqual(lines, [
      `  · Saved a screenshot: ${path} (1280x800, 84 KB)`,
      `    ${SANDBOX_ON}`,
      `    ⎿ image · 1280x800 · 84 KB · ~/.nexus/attachments/${sha}.png`,
    ]);
  });

  const ERRORS = [
    "tool-browser needs a browser: add one of chromium, chromium-browser, google-chrome or chrome to capabilities.shell.allow",
    "tool-browser: capabilities.shell.allow grants chromium, but no chromium is on PATH; install Chrome or Chromium on this host first (mur deploy run does not upload host programs)",
    "tool-browser: chromium exited with 133 while starting: (nothing on stderr); set capabilities.resources.memory_bytes to at least 85899345920 (80 GiB), for example 274877906944",
    "tool-browser: the call ran out of its 90 s",
    "tool-browser: another tool-browser call is still running",
  ];
  for (const err of ERRORS) {
    test(`error, whole and wrapped: ${err.slice(0, 48)}…`, () => {
      // An error's summary equals its data, so either reaches nexus as this one line.
      for (const width of [50, 120]) {
        const r = rows(err, width);
        assert.ok(r.every((l) => l.length <= width), JSON.stringify(r));
        assert.ok(!r.some((l) => l.includes("…")), JSON.stringify(r));
        assert.equal(joined(err, width), err);
      }
    });
  }

  test("escapes in a banner or a console line never reach the output", () => {
    const s = `browser: chromium 1\x1b[2J\x1b]0;x\x07, local, headless; Chrome sandbox on\n[error] \x1b[31mred\x1b]8;;http://evil\x07 (file:///w/index.html:4)`;
    const raw = renderToolArtifact(SRC, s, 120);
    for (const line of raw) {
      assert.ok(!/\x1b\[(?!0m|2m)[0-9;]*[A-Za-z]/.test(line), JSON.stringify(line));
      assert.ok(!line.includes("\x07") && !line.includes("\x1b]"), JSON.stringify(line));
    }
    assert.equal(bullet(s), "Read 1 console message, 1 error");
  });
});

describe("phrases", () => {
  const ctx = { workdir: "/w" };
  const cases: [string | undefined, string][] = [
    [undefined, "Using the browser…"],
    ["{}", "Using the browser…"],
    ['{"action":"open","url":"index.html"}', "Opening index.html"],
    ['{"action":"open","url":"/w/site/index.html"}', "Opening site/index.html"],
    ['{"action":"open","url":"file:///w/site/my%20page.html"}', "Opening site/my page.html"],
    ['{"action":"open","url":"file:///elsewhere/a.html"}', "Opening file:///elsewhere/a.html"],
    ['{"action":"open","url":"https://example.com/"}', "Opening https://example.com/"],
    ['{"action":"open"', "Opening…"],
    ['{"action":"snapshot"}', "Reading the page"],
    ['{"action":"snapshot","ref":"e3"}', "Reading part of the page"],
    ['{"action":"click","ref":"e9"}', "Clicking e9"],
    ['{"action":"click"}', "Clicking…"],
    ['{"action":"type","ref":"e5","text":"x"}', "Typing into e5"],
    ['{"action":"type"}', "Typing…"],
    ['{"action":"press","key":"Enter"}', "Pressing Enter"],
    ['{"action":"press"}', "Pressing a key…"],
    ['{"action":"select","ref":"e1","value":"Blue"}', 'Choosing "Blue"'],
    ['{"action":"select"}', "Choosing…"],
    ['{"action":"wait","text":"Done"}', 'Waiting for "Done"'],
    ['{"action":"wait","ref":"e7"}', "Waiting for e7"],
    ['{"action":"wait","ms":500}', "Waiting 500 ms"],
    ['{"action":"wait"}', "Waiting…"],
    ['{"action":"back"}', "Going back"],
    ['{"action":"console"}', "Reading the console"],
    ['{"action":"network"}', "Checking failed requests"],
    ['{"action":"screenshot"}', "Taking a screenshot"],
    ['{"action":"screenshot","full_page":true}', "Taking a screenshot of the whole page"],
    ['{"action":"close"}', "Closing the browser"],
  ];
  for (const [input, phrase] of cases) {
    test(`${input ?? "no input"} → ${phrase}`, () => {
      assert.equal(presentToolCall("tool-browser", input, ctx), phrase);
    });
  }

  test("another tool's name is not the browser's", () => {
    assert.equal(presentToolCall("tool-browserish", '{"action":"open","url":"x"}', ctx), "Using tool-browserish");
  });

  test("a ref is named from the newest earlier browser line that carries it, sanitised", () => {
    const earlier = [
      { source: SRC, summary: SNAPSHOT, fenceSource: null },
      { source: "tool-read", summary: '- button "Wrong" [ref=e2]', fenceSource: null },
      { source: SRC, summary: 'changed: +1 -1 lines\n- - button "Save" [ref=e2]\n+ - button "Sa\x1b[31mve now" [ref=e2]', fenceSource: null },
    ];
    assert.equal(presentToolCall("tool-browser", '{"action":"click","ref":"e2"}', { workdir: "/w", earlier }), 'Clicking "Save now"');
    assert.equal(presentToolCall("tool-browser", '{"action":"type","ref":"e5","text":"x"}', { workdir: "/w", earlier }), 'Typing into "Name"');
    assert.equal(presentToolCall("tool-browser", '{"action":"wait","ref":"e1"}', { workdir: "/w", earlier }), 'Waiting for "waiting"');
    assert.equal(presentToolCall("tool-browser", '{"action":"click","ref":"e3"}', { workdir: "/w", earlier }), "Clicking e3");
  });
});
