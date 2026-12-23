// The far side of a `command` target in tests/transitTarget.command.test.ts: run as
// `node --import tsx targetChild.ts transit …`. It appends its argv and environment to
// $TARGET_CHILD_ENV_DUMP (one JSON line), drops the leading `transit`, and runs the rest
// through runTransitCli with real stdio. The daemon `target provision` starts runs this same
// script again (`… targetChild.ts transit daemon …`), so it is a real grandchild process.
// A non-empty $TARGET_CHILD_PROC_ROOT is the proc root its target verbs read control groups under, and
// $TARGET_CHILD_DAEMON_START_WAIT_MS how long provision waits for the daemon to take the board.
// It starts and stops no systemd unit.
import fs from "node:fs";

import { runTransitCli } from "../../src/transit/cli.js";
import { NO_UNITS } from "./targetLibrary.js";

const dump = process.env.TARGET_CHILD_ENV_DUMP;
const argv = [process.execPath, ...process.execArgv, process.argv[1], ...process.argv.slice(2)];
if (dump !== undefined && dump !== "") fs.appendFileSync(dump, `${JSON.stringify({ argv, env: process.env })}\n`);
let args = process.argv.slice(2);
if (args[0] === "transit") args = args.slice(1);
const procRoot = process.env.TARGET_CHILD_PROC_ROOT ?? "";
const startWait = process.env.TARGET_CHILD_DAEMON_START_WAIT_MS ?? "";
const code = await runTransitCli(args, {
  cwd: process.cwd(),
  stdout: process.stdout,
  stderr: process.stderr,
  interactive: false,
  target: { ...NO_UNITS, ...(procRoot === "" ? {} : { procRoot }), ...(startWait === "" ? {} : { daemonStartWaitMs: Number(startWait) }) },
});
process.exit(code);
