// A stand-in for a capsule run whose command needs more memory than its limit, for
// tests/transitRun.memoryRaise.cgroup.test.ts. No mur and no model: it waits a second so
// the run's cgroup is sampled before anything happens, then spawns a child that allocates
// and touches $STAND_IN_MIB MiB (default 700). When the kernel kills the child it waits a
// second more, so a sample sees memory.events' oom_kill, and exits 1. When the child
// finishes it writes $STAND_IN_REPORT_TEXT to $STAND_IN_REPORT_FILE, when given, and exits 0.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MiB = 2 ** 20;
const CHUNK_MIB = 16;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.argv[2] === "child") {
  const want = Number(process.env.STAND_IN_MIB ?? 700);
  const held = [];
  for (let i = 0; i < Math.ceil(want / CHUNK_MIB); i++) {
    const chunk = Buffer.allocUnsafe(CHUNK_MIB * MiB);
    chunk.fill(i % 251);
    held.push(chunk);
  }
  await sleep(200);
  process.stdout.write(`allocated ${held.length * CHUNK_MIB} MiB\n`);
  process.exit(0);
} else {
  await sleep(1000);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "child"], { stdio: "inherit" });
  const [code, signal] = await new Promise((resolve) => child.on("exit", (c, s) => resolve([c, s])));
  if (code !== 0 || signal !== null) {
    process.stderr.write(`the child ended with ${signal ?? `exit ${code}`}\n`);
    await sleep(1000);
    process.exit(1);
  }
  const file = process.env.STAND_IN_REPORT_FILE;
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, process.env.STAND_IN_REPORT_TEXT ?? "");
  }
  process.exit(0);
}
