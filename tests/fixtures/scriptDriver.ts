// A transit driver in a process of its own, for tests that kill it.
//
// Run as `node --import tsx tests/fixtures/scriptDriver.ts <script> <cwd>`: it
// runs <script> through `spawnScript` in <cwd> with its own environment,
// prints the run id and a newline on stdout, then stays alive until it is
// killed. Imported, it is `startScriptDriver`, which launches it.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { spawnScript } from "../../src/transit/run/script.js";

const SELF = fileURLToPath(import.meta.url);

export interface ScriptDriver {
  /** The driver process. */
  driver: ChildProcess;
  /** The id of the script run it started. */
  scriptId: string;
  /** SIGKILLs the driver and waits for it to exit. */
  crash(): Promise<void>;
}

/** Starts a driver process running `script` in `cwd` and waits for its run id. */
export function startScriptDriver(script: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<ScriptDriver> {
  const driver = spawn(process.execPath, ["--import", "tsx", SELF, script, cwd], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve) => driver.once("exit", () => resolve()));
  const crash = async () => {
    if (driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL");
    await exited;
  };
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    driver.stderr!.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    driver.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const newline = out.indexOf("\n");
      if (newline !== -1) resolve({ driver, scriptId: out.slice(0, newline), crash });
    });
    driver.once("exit", (code, signal) => reject(new Error(`the script driver exited (${code ?? signal}) before it printed a run id: ${err}`)));
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [script, cwd] = process.argv.slice(2);
  const run = await spawnScript({ script: script!, cwd: cwd!, env: process.env, timeoutMs: 600_000, outputFile: null });
  process.stdout.write(`${run.scriptId}\n`);
  setInterval(() => {}, 60_000);
}
