#!/usr/bin/env node
// Per-file test runner behind `npm test`.
//
// Each tests/*.test.ts runs in its own child process under a per-file timeout.
// `node --test --test-timeout` is per-test, so a file whose tests all pass but whose
// process never exits (a leaked interval, an open handle) would hang a single
// `tsx --test tests/*.test.ts` invocation forever. Here that file is killed, named,
// and counted as failed; the whole process group is killed so nothing is orphaned.
//
// Usage:  node scripts/run-tests.mjs [--dir <dir>] [file ...]
//   file ...     run exactly these files instead of discovering *.test.ts in --dir
//   --dir <dir>  directory to discover *.test.ts in (default: tests/ next to scripts/)
//
// Environment:
//   NEXUS_TEST_FILE_TIMEOUT_MS  per-file timeout in ms (default 60000; the slowest
//                               file takes about 3s)
//   NEXUS_TEST_CONCURRENCY      files run at once (default: min(CPU count, 8))
//   NEXUS_TRANSIT_MACHINE_FILE  when unset, each file gets a fresh one under the temp
//                               directory, so no test counts capsules in the user's
//                               ~/.nexus/transit/machine.sqlite
//   NEXUS_TRANSIT_HOST_FACTS    when unset, each file gets a fresh JSON file under the temp
//                               directory saying 1 TiB available of 1 TiB and 64 vCPUs, so
//                               no test's admission depends on the memory or CPU count of
//                               the machine running the suite
//
// Exit status is non-zero if any file fails or times out, if fewer files ran than
// were discovered, or if none were discovered. Node built-ins only; Node >= 18.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// What each test file's host says when NEXUS_TRANSIT_HOST_FACTS is unset: ample for any test.
const HOST_FACTS = { memAvailableBytes: 1099511627776, memTotalBytes: 1099511627776, vcpus: 64 };
const DEFAULT_TIMEOUT_MS = 60_000;

function positiveInt(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`${name} must be a positive integer, got "${raw}"`);
    process.exit(2);
  }
  return n;
}

const timeoutMs = positiveInt(process.env.NEXUS_TEST_FILE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 'NEXUS_TEST_FILE_TIMEOUT_MS');
const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const concurrency = positiveInt(process.env.NEXUS_TEST_CONCURRENCY, Math.min(cpus, 8), 'NEXUS_TEST_CONCURRENCY');

let dir = path.join(root, 'tests');
const explicit = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dir') {
    if (i + 1 >= argv.length) {
      console.error('--dir needs a value');
      process.exit(2);
    }
    dir = path.resolve(argv[++i]);
  } else {
    explicit.push(path.resolve(argv[i]));
  }
}

const files = explicit.length > 0
  ? explicit
  : (existsSync(dir) ? readdirSync(dir) : [])
      .filter((name) => name.endsWith('.test.ts'))
      .sort()
      .map((name) => path.join(dir, name));

const tsx = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
const ANSI = /\x1b\[[0-9;]*m/g;

function countOf(output, label) {
  const m = output.replace(ANSI, '').match(new RegExp(`^(?:# |ℹ )${label} (\\d+)$`, 'm'));
  return m ? Number(m[1]) : 0;
}

// Run from inside another `node --test` process (tests/runTests.test.ts does), the
// inherited NODE_TEST_CONTEXT makes a nested `--test` emit machine output and hide
// failures, so children must not see it.
const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;

function runFile(file) {
  return new Promise((resolve) => {
    const started = Date.now();
    // detached: the child leads its own process group, so one signal reaches tsx,
    // node --test and its per-file subprocess alike.
    const env = childEnv.NEXUS_TRANSIT_MACHINE_FILE
      ? { ...childEnv }
      : { ...childEnv, NEXUS_TRANSIT_MACHINE_FILE: path.join(mkdtempSync(path.join(os.tmpdir(), 'nexus-machine-file-')), 'machine.sqlite') };
    // Each file's approval key for the work folders' waits, so no test reads or makes ~/.nexus's.
    if (!childEnv.NEXUS_TRIGGER_KEY_FILE) {
      env.NEXUS_TRIGGER_KEY_FILE = path.join(mkdtempSync(path.join(os.tmpdir(), 'nexus-approval-key-')), 'approval.key');
    }
    if (!childEnv.NEXUS_TRANSIT_HOST_FACTS) {
      const hostFacts = path.join(mkdtempSync(path.join(os.tmpdir(), 'nexus-host-facts-')), 'host.json');
      writeFileSync(hostFacts, JSON.stringify(HOST_FACTS));
      env.NEXUS_TRANSIT_HOST_FACTS = hostFacts;
    }
    const child = spawn(tsx, ['--test', '--experimental-test-module-mocks', file], {
      cwd: root,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timedOut = false;
    let settled = false;
    const collect = (chunk) => { output += chunk; };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);

    const killGroup = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
    };
    const finish = (status, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(); // reap any grandchild that outlived its parent
      resolve({
        file, status, code, output,
        ms: Date.now() - started,
        tests: countOf(output, 'tests'),
        pass: countOf(output, 'pass'),
      });
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); finish('timeout', null); }, timeoutMs);

    child.on('error', (err) => { output += `spawn failed: ${err.message}\n`; finish('fail', null); });
    child.on('close', (code) => finish(timedOut ? 'timeout' : code === 0 ? 'pass' : 'fail', code));
  });
}

const rel = (f) => path.relative(root, f) || f;

async function main() {
  console.log(`running ${files.length} test file(s), concurrency ${concurrency}, per-file timeout ${timeoutMs}ms`);
  const results = [];
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const file = files[next++];
      const r = await runFile(file);
      results.push(r);
      const label = r.status === 'pass' ? 'ok     ' : r.status === 'timeout' ? 'TIMEOUT' : 'FAIL   ';
      console.log(`${label} ${rel(file)} (${r.ms}ms)`);
      if (r.status !== 'pass') {
        if (r.status === 'timeout') {
          console.log(`  ${rel(file)} did not terminate within ${timeoutMs}ms and was killed`);
        }
        console.log(r.output.trimEnd().split('\n').map((l) => `  | ${l}`).join('\n'));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));

  const passed = results.filter((r) => r.status === 'pass').length;
  const timedOutFiles = results.filter((r) => r.status === 'timeout');
  const failedFiles = results.filter((r) => r.status === 'fail');
  const sum = (key) => results.reduce((n, r) => n + r[key], 0);
  console.log(
    `files discovered ${files.length}, run ${results.length}, passed ${passed}, ` +
    `failed ${failedFiles.length}, timed out ${timedOutFiles.length}`,
  );
  console.log(`tests ${sum('tests')}, pass ${sum('pass')}`);
  for (const r of timedOutFiles) console.log(`timed out: ${rel(r.file)}`);
  for (const r of failedFiles) console.log(`failed: ${rel(r.file)}`);
  if (files.length === 0) console.error(`no test files discovered in ${dir}`);

  const ok = files.length > 0 && results.length === files.length && passed === files.length;
  process.exit(ok ? 0 : 1);
}

main();
