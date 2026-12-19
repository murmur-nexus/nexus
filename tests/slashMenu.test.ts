// The `/` list's matching, row layout and scroll window: pure, no terminal, no disk.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { resolveSlashEntries } from "../src/components/commandRegistry.js";
import type { ResolvedSlashEntry, SlashEntry, SlashScope } from "../src/components/commandRegistry.js";
import { SLASH_MENU_ROWS, SlashMenu, formatSlashMenuRow, matchSlashEntries } from "../src/components/SlashMenu.js";
import { stripAnsi, visibleWidth } from "../src/tui/index.js";

function entry(name: string, source: string, opts: { description?: string; kind?: string; scope?: SlashScope; rank?: number } = {}): SlashEntry {
  return {
    name,
    description: opts.description ?? `${name} entry`,
    kind: opts.kind ?? "widget",
    source,
    scope: opts.scope ?? "user",
    rank: opts.rank ?? 200,
    run: () => {},
  };
}

function resolved(...entries: SlashEntry[]): ResolvedSlashEntry[] {
  return resolveSlashEntries(entries).entries;
}

const names = (items: { address: string }[]) => items.map((i) => i.address);

describe("matchSlashEntries", () => {
  test('"" lists every addressable entry in input order; a shadowed one is absent', () => {
    const entries = resolved(
      entry("help", "nexus", { scope: "built-in", rank: 0 }),
      entry("review", "claude"),
      entry("review", "claude", { description: "the shadowed copy" }),
      entry("deploy", "agents", { rank: 300 }),
    );
    assert.equal(entries.filter((e) => e.addresses.length === 0).length, 1, "one entry is shadowed");
    const items = matchSlashEntries(entries, "");
    assert.deepEqual(names(items), ["help", "review", "deploy"]);
    assert.ok(items.every((i) => i.tier === 0));
    assert.ok(!items.some((i) => i.entry.description === "the shadowed copy"));
  });

  test('"co" over [deco, config]: config (prefix) first, deco (contains) second', () => {
    const entries = resolved(entry("deco", "claude"), entry("config", "claude"));
    const items = matchSlashEntries(entries, "co");
    assert.deepEqual(names(items), ["config", "deco"]);
    assert.deepEqual(items.map((i) => i.tier), [0, 1]);
  });

  test('"CO" matches the same as "co"', () => {
    const entries = resolved(entry("deco", "claude"), entry("config", "claude"));
    assert.deepEqual(names(matchSlashEntries(entries, "CO")), ["config", "deco"]);
  });

  test('"zzzq" matches nothing', () => {
    const entries = resolved(entry("deco", "claude"), entry("config", "claude"));
    assert.deepEqual(matchSlashEntries(entries, "zzzq"), []);
  });

  test('"claude:" picks the qualified address of ["dup", "claude:dup"]', () => {
    const entries = resolved(entry("dup", "claude"));
    assert.deepEqual(entries[0].addresses, ["dup", "claude:dup"]);
    const items = matchSlashEntries(entries, "claude:");
    assert.equal(items.length, 1);
    assert.equal(items[0].address, "claude:dup");
    assert.equal(items[0].tier, 0);
  });
});

describe("formatSlashMenuRow", () => {
  const long = "x".repeat(150) + "\n" + "y".repeat(150);

  for (const width of [80, 40]) {
    test(`every row fits ${width} columns; a 300-character description is cut with …`, () => {
      const entries = resolved(
        entry("help", "nexus", { scope: "built-in", rank: 0, description: "List available commands" }),
        entry("longwinded", "claude", { description: long }),
        entry("bare", "claude", { description: "" }),
      );
      const menu = new SlashMenu();
      menu.setItems(matchSlashEntries(entries, ""));
      const rows = menu.render(width);
      assert.equal(rows.length, 3);
      for (const row of rows) assert.ok(visibleWidth(row) <= width, `${visibleWidth(row)} > ${width}: ${JSON.stringify(row)}`);
      const longRow = stripAnsi(rows[1]);
      assert.ok(longRow.includes("/longwinded"), longRow);
      assert.ok(longRow.includes("…"), longRow);
      assert.ok(longRow.endsWith("· claude"), longRow);
      assert.ok(!longRow.includes("\n"));
    });
  }

  test("every row fits at any width from 20 to 120", () => {
    const entries = resolved(
      entry("a-really-quite-long-entry-name", "some-long-source", { description: long }),
      entry("x", "s", { description: "short" }),
      entry("empty", "s", { description: "" }),
    );
    const items = matchSlashEntries(entries, "");
    for (let width = 20; width <= 120; width++) {
      for (const [i, item] of items.entries()) {
        const row = formatSlashMenuRow(item, 31, width, i === 0);
        assert.ok(visibleWidth(row) <= width, `width ${width}: ${JSON.stringify(stripAnsi(row))}`);
      }
    }
  });

  test("a new kind from a new source renders as /name  desc  · source, with no kind text", () => {
    const [item] = matchSlashEntries(resolved(entry("frob", "fake", { kind: "widget", description: "Frobnicate a thing" })), "");
    const row = stripAnsi(formatSlashMenuRow(item, visibleWidth("/frob"), 80, false));
    assert.equal(row, "    /frob  Frobnicate a thing  · fake");
    assert.ok(!row.includes("widget"));
  });

  test("an empty description renders /name  · source", () => {
    const [item] = matchSlashEntries(resolved(entry("bare", "claude", { description: "" })), "");
    assert.equal(stripAnsi(formatSlashMenuRow(item, 5, 80, false)), "    /bare  · claude");
  });

  test("the selected row has ❯ and a bold name", () => {
    const [item] = matchSlashEntries(resolved(entry("bare", "claude")), "");
    const row = formatSlashMenuRow(item, 5, 80, true);
    assert.ok(row.startsWith("  ❯ \x1b[1m/bare\x1b[0m"), JSON.stringify(row));
  });
});

describe("SlashMenu scrolling", () => {
  const twelve = resolved(...Array.from({ length: 12 }, (_, i) => entry(`e${String(i + 1).padStart(2, "0")}`, "s")));

  function selectedRow(menu: SlashMenu): string {
    const rows = menu.render(80).map(stripAnsi);
    const marked = rows.filter((r) => r.includes("❯"));
    assert.equal(marked.length, 1, "exactly one row is selected and it is in the window");
    return marked[0];
  }

  test("12 items: at most 8 rows, move wraps both ways, the selection always shows", () => {
    const menu = new SlashMenu();
    menu.setItems(matchSlashEntries(twelve, ""));
    assert.equal(menu.render(80).length, SLASH_MENU_ROWS);
    assert.match(selectedRow(menu), /\/e01/);

    // Down through the bottom of the window scrolls by one.
    for (let i = 2; i <= 12; i++) {
      menu.move(1);
      assert.equal(menu.selected()?.address, `e${String(i).padStart(2, "0")}`);
      assert.ok(selectedRow(menu).includes(`/e${String(i).padStart(2, "0")}`));
      assert.ok(menu.render(80).length <= SLASH_MENU_ROWS);
    }
    // Ending on item 12 shows items 5–12.
    assert.deepEqual(menu.render(80).map((r) => stripAnsi(r).trim().replace(/^❯ /, "").split(" ")[0]),
      ["/e05", "/e06", "/e07", "/e08", "/e09", "/e10", "/e11", "/e12"]);

    // Wrap forward to the first shows the first eight.
    menu.move(1);
    assert.equal(menu.selected()?.address, "e01");
    assert.match(stripAnsi(menu.render(80)[0]), /❯ \/e01/);
    assert.match(stripAnsi(menu.render(80)[7]), /\/e08/);

    // Wrap backward to the last shows the last eight.
    menu.move(-1);
    assert.equal(menu.selected()?.address, "e12");
    assert.match(stripAnsi(menu.render(80)[0]), /\/e05/);
    assert.match(stripAnsi(menu.render(80)[7]), /❯ \/e12/);

    // Up from the top of a scrolled window scrolls up by one.
    for (let i = 0; i < 7; i++) menu.move(-1);
    assert.equal(menu.selected()?.address, "e05");
    menu.move(-1);
    assert.equal(menu.selected()?.address, "e04");
    assert.match(stripAnsi(menu.render(80)[0]), /❯ \/e04/);
  });

  test("setItems resets the selection and window; an empty list renders nothing and ignores move", () => {
    const menu = new SlashMenu();
    menu.setItems(matchSlashEntries(twelve, ""));
    menu.move(-1);
    menu.setItems(matchSlashEntries(twelve, "e1"));
    assert.equal(menu.selected()?.address, "e10");
    menu.setItems([]);
    menu.move(1);
    assert.equal(menu.selected(), undefined);
    assert.deepEqual(menu.render(80), []);
  });
});
