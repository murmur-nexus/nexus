// A stand-in `gh` for the shipped confirm_check: put its directory first on the
// check's PATH. Each call appends its arguments, one per line and then a blank
// line, to `log`, prints the answer's lines and exits with its code.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { hostConfirmCheckRunner, type ConfirmCheckRunner } from "../../src/transit/run/index.js";

export interface GhStub {
  dir: string;
  log: string;
  /** What the next calls print (`gh pr list --jq` output, one `<STATE> <url>` per line) and exit with. */
  answer(lines: string[], code?: number): void;
  /** The argument lists of every call so far. */
  calls(): string[][];
  /** `hostConfirmCheckRunner()`, with this stub first on each check's PATH. */
  runner(): ConfirmCheckRunner;
}

export function makeGhStub(): GhStub {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gh-stub-")));
  const log = path.join(dir, "calls.log");
  const out = path.join(dir, "answer.txt");
  const code = path.join(dir, "code.txt");
  fs.writeFileSync(
    path.join(dir, "gh"),
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\necho >> '${log}'\ncat '${out}'\nexit $(cat '${code}')\n`,
    { mode: 0o755 },
  );
  const stub: GhStub = {
    dir,
    log,
    answer(lines, exit = 0) {
      fs.writeFileSync(out, lines.map((l) => `${l}\n`).join(""));
      fs.writeFileSync(code, String(exit));
    },
    calls() {
      if (!fs.existsSync(log)) return [];
      return fs
        .readFileSync(log, "utf8")
        .split("\n\n")
        .filter((c) => c.trim() !== "")
        .map((c) => c.split("\n").filter((l) => l !== ""));
    },
    runner() {
      const host = hostConfirmCheckRunner();
      return (req) => host({ ...req, env: { ...req.env, PATH: `${dir}:${req.env.PATH ?? ""}` } });
    },
  };
  stub.answer([], 0);
  return stub;
}
