// The two notify commands docs/content/reference/preset.md offers work as written:
// notify-send against a stub on PATH, and the Slack webhook command against a
// local HTTP server, with a title and a reason that need escaping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";

import { openBoard, type NeedsHumanItem } from "../src/transit/board/index.js";
import { createNotifier, hostNotifyRun, notifyEnv } from "../src/transit/notify.js";
import { patchPreset } from "./support/intervene.js";
import { loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const REFERENCE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "content", "reference", "preset.md");
const HEADING = "## `notify`";
const TITLE = `Fix "the" parser's quotes`;
const REASON = 'CI failed: "lint"\nsee the run log';

/** The `notify:` mappings in the section's yaml fences, in order. */
function referenceBlocks(): { command: string; on?: string[] }[] {
  const text = fs.readFileSync(REFERENCE, "utf8");
  const start = text.indexOf(`\n${HEADING}\n`);
  assert.ok(start >= 0, `${HEADING} in ${REFERENCE}`);
  const rest = text.slice(start + HEADING.length + 2);
  const next = rest.search(/^## /m);
  const section = next < 0 ? rest : rest.slice(0, next);
  const blocks = [...section.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map((m) => (parseYaml(m[1]) as { notify: { command: string; on?: string[] } }).notify);
  assert.equal(blocks.length, 2, "the section holds exactly two yaml blocks");
  for (const b of blocks) assert.equal(typeof b.command, "string");
  return blocks;
}

/** A board whose card 1 has the title and an open item with the reason above; its preset notifies with `notify`. */
async function boardWith(notify: { command: string; on?: string[] }) {
  const p = makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 0" } }, { name: "Done", roster: null }], workspace: "none" });
  patchPreset(p.presetFile, (_stages, preset) => void (preset.notify = notify));
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: TITLE, stage: "Build" }]);
  await board.write((tx) => void tx.appendEvent({ cardId: card.cardId, kind: "domain", name: "ci-failed", needsHuman: true, reason: REASON }));
  const preset = await loadTestPreset(p.presetFile);
  return { ...p, board, preset, card };
}

test("S14a: the notify-send block passes exactly the title line and the reason", async () => {
  const [desktop] = referenceBlocks();
  assert.match(desktop.command, /^notify-send /);
  const p = await boardWith(desktop);
  try {
    const bin = path.join(p.dir, "stub-bin");
    fs.mkdirSync(bin);
    const argsFile = path.join(p.dir, "notify-send.args");
    fs.writeFileSync(path.join(bin, "notify-send"), `#!/bin/sh\nprintf '%s\\0' "$@" > '${argsFile}'\n`, { mode: 0o755 });
    const notifier = createNotifier({
      board: p.board,
      projectDir: p.dir,
      preset: p.preset,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const entries = await notifier.pass();
    assert.deepEqual(
      entries.map((e) => e.kind),
      ["notified"],
      JSON.stringify(entries),
    );
    const args = fs.readFileSync(argsFile, "utf8").split("\0").slice(0, -1);
    assert.deepEqual(args, [`Transit: card ${p.card.number}`, REASON]);
  } finally {
    await p.board.close();
  }
});

const hasCurl = (() => {
  try {
    return execFileSync("/bin/sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim() !== "";
  } catch {
    return false;
  }
})();

test("S14b: the Slack block posts JSON whose text holds the number, title and reason; an HTTP error fails it", async () => {
  const [, slack] = referenceBlocks();
  assert.match(slack.command, /curl -fsS/);
  assert.match(slack.command, /\$SLACK_WEBHOOK_URL/);
  if (!hasCurl) {
    // Waived on a host without curl: the block's syntax is still checked.
    execFileSync("/bin/sh", ["-n", "-c", slack.command]);
    return;
  }

  const requests: { method: string; type: string | undefined; body: string }[] = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", type: req.headers["content-type"], body });
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(status === 200 ? "ok" : "no");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/services/T0/B0/x`;
  const p = await boardWith(slack);
  try {
    const env = { ...process.env, SLACK_WEBHOOK_URL: url };
    const notifier = createNotifier({ board: p.board, projectDir: p.dir, preset: p.preset, env });
    const entries = await notifier.pass();
    assert.deepEqual(
      entries.map((e) => e.kind),
      ["notified"],
      JSON.stringify(entries),
    );
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, "POST");
    assert.equal(request.type, "application/json");
    const { text } = JSON.parse(request.body) as { text: string };
    for (const part of [String(p.card.number), TITLE, REASON]) assert.ok(text.includes(part), `${JSON.stringify(part)} in ${JSON.stringify(text)}`);

    status = 500;
    const [item] = (await p.board.needsHuman()) as NeedsHumanItem[];
    const state = { card: item.card, state: "needs_human" as const, key: "k", reason: item.reason };
    const failed = await hostNotifyRun({ command: slack.command, cwd: p.dir, env: notifyEnv(env, state, p.dir), timeoutMs: 30_000 });
    assert.equal(failed.ok, false);
    assert.notEqual(failed.exitCode, 0);
    assert.equal(requests.length, 2);
  } finally {
    await p.board.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
