// Child process for tests/exitFlush.test.ts: starts the real terminal (which installs
// the signal handlers), registers a flush that writes the marker file named in argv,
// prints `ready`, and waits to be ended.
//
//   exitFlushChild.ts <marker> [exit | unregister | throw-first]
//
// `exit` ends itself with a plain process.exit; `unregister` takes the flush back off
// (twice) and then exits; `throw-first` registers a throwing flush ahead of the marker's.
import fs from "node:fs";
import { Terminal } from "../../src/tui/terminal.js";
import { onProcessExit } from "../../src/exitFlush.js";

const [marker, mode] = process.argv.slice(2);
if (!marker) throw new Error("usage: exitFlushChild.ts <marker> [mode]");

new Terminal().start(() => {});
if (mode === "throw-first") {
  onProcessExit(() => {
    throw new Error("this flush fails");
  });
}
const unregister = onProcessExit(() => fs.writeFileSync(marker, "flushed"));
if (mode === "unregister") {
  unregister();
  unregister();
}
process.stdout.write("ready\n");
if (mode === "exit" || mode === "unregister" || mode === "throw-first") {
  setTimeout(() => process.exit(0), 20);
}
