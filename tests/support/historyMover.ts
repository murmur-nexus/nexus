// S3's mover: a person running `nexus transit mv <k> Next` for k = 1…50, one
// after another, each a separate command with its own board open. Prints one
// JSON line per command.
//
// argv: <projectDir> <busy policy JSON>
import { PassThrough } from "node:stream";

import type { BusyPolicy } from "../../src/transit/board/index.js";
import { runInterventionCommand } from "../../src/transit/intervene/commands.js";
import { NO_EFFECTS } from "./intervene.js";

const [projectDir, busyJson] = process.argv.slice(2);
const busy = JSON.parse(busyJson) as Partial<BusyPolicy>;

for (let k = 1; k <= 50; k++) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runInterventionCommand("mv", [String(k), "Next", "--project", projectDir], {
    cwd: projectDir,
    stdout,
    stderr,
    interactive: false,
    confirm: async () => false,
    interventions: NO_EFFECTS,
    boardOptions: { busy },
  });
  process.stdout.write(`${JSON.stringify({ k, code, out, err })}\n`);
}
