// The programs world of tests/transitPresets.rustSdlc.programs*.test.ts (12604fd8, e05f7857): a world of
// rustSdlcGithub.ts whose origin holds a crate, with the stand-in cargo below, and the helpers those files share.
// Each test file still calls installWithExtraPrograms for the extra_programs values its worlds use.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { bash, git, world, write, type Ran, type World } from "./rustSdlcGithub.js";

export const NOTHING_STARTED = "preflight: nothing was started. Missing: ";
export const CAPSULES = "builder, reviewer and verifier capsules";
export const COMPILING = "note     compiling the tests of main (the first time can take as long as a full build)";
export const LOCK = "version = 4\n";
export const REGISTRY_LOCK = `${LOCK}[[package]]\nname = "itoa"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
export const CRATE = { "Cargo.toml": '[package]\nname = "tally"\n', "Cargo.lock": LOCK, "tests/adds.rs": "fn adds() {}\n" };

/**
 * Records its arguments, whether it is offline and its target folder, one line a call. As the real one does, `vendor` fails
 * where .cargo/config.toml says offline. A compile fails the way rustc words it when a file under tests/ holds BROKEN or
 * NOLIB, and never ends when one holds SLOW.
 */
export const CARGO = `#!/bin/bash
dir="$(cd "$(dirname "$0")/.." && pwd)"
echo "$*|offline=\${CARGO_NET_OFFLINE:-}|$(basename "\${CARGO_TARGET_DIR:-none}")" >> "$dir/cargo.log"
case "$1" in
  vendor)
    [ ! -f "$dir/vendor-fails" ] && ! grep -q 'offline = true' .cargo/config.toml 2>/dev/null || { echo "error: no network" >&2; exit 101; }
    mkdir -p "$3" ;;
  test|nextest)
    if grep -rqs SLOW tests; then echo $$ > "$dir/cargo.pid"; exec sleep 300; fi
    if grep -rqs NOLIB tests; then
      printf 'error: linking with \`cc\` failed: exit status: 1\\n  |\\n  = note: rust-lld: error: unable to find library -lfoo\\n' >&2; exit 101
    fi
    if grep -rqs BROKEN tests; then
      printf 'warning: unused variable\\n --> src/lib.rs:1:1\\n' | sed 2d >&2
      printf 'error[E0425]: cannot find function \`missing\` in this scope\\n  --> tests/adds.rs:3:30\\n   |\\nerror: could not compile\\n' >&2; exit 101
    fi ;;
esac
`;

/** A world whose project this machine's git can read, with the stand-in cargo, and `files` on origin's main. */
export function programsWorld(name: string, files: Record<string, string> = CRATE, opts: Parameters<typeof world>[1] = { extraPrograms: "python3,cmake" }): World {
  const w = world(name, opts);
  git(w.project, ["remote", "set-url", "origin", `file://${w.github.remote}`]);
  for (const c of ["cargo", "cargo-nextest"]) write(path.join(w.github.bin, c), CARGO, 0o755);
  w.github.openPr("main", { head_ref: "someone/else" });
  push(w, files);
  return w;
}

/** Commits `files` to origin's main. */
export function push(w: World, files: Record<string, string>): void {
  const other = path.join(w.dir, "other");
  if (!fs.existsSync(other)) git(w.dir, ["clone", "-q", `file://${w.github.remote}`, other]);
  for (const [f, text] of Object.entries(files)) write(path.join(other, f), text);
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "--allow-empty", "-m", "trunk"]);
  git(other, ["push", "-q", "origin", "main"]);
}

export const board = (w: World, command: "start" | "preflight", env: NodeJS.ProcessEnv = {}): Promise<Ran> =>
  bash([path.join(w.board, "scripts", "board.sh"), command], w.dir, { ...w.env, RUSTUP_TOOLCHAIN: "stable", ...env });

export const lines = (w: World, file: string): string[] => (fs.existsSync(path.join(w.dir, file)) ? fs.readFileSync(path.join(w.dir, file), "utf8").split("\n").filter(Boolean) : []);
export const compiles = (w: World): string[] => lines(w, "cargo.log").filter((l) => /^(test|nextest)/.test(l));
/** The lines from the first of the two checks on. */
export const checked = (r: Ran): string[] => r.out.trimEnd().split("\n").slice(r.out.split("\n").findIndex((l) => l.includes("can read origin")) + 1);
export const daemons = (w: World): string[] => lines(w, "nexus.log").filter((l) => l.startsWith('["transit","daemon"'));
export const clones = (w: World): string[] => fs.readdirSync(path.join(w.dir, "cache")).filter((f) => f.startsWith("clone-") && !f.endsWith(".log"));
export const probes = (w: World): string => git(w.github.remote, ["for-each-ref", "refs/heads/rsdlc-preflight-*"]);

/** What a failed run must be: exit 1, every MISSING reason on the one stderr line, no daemon, no branch left. */
export function assertStopped(w: World, r: Ran, reasons: string[]): void {
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.out.split("\n").filter((l) => l.startsWith("MISSING")), reasons.map((x) => `MISSING  ${x}`));
  assert.equal(r.err, `${NOTHING_STARTED}${reasons.join("; ")}\n`);
  assert.deepEqual(daemons(w), []);
  assert.equal(probes(w), "");
  w.clean();
}

/** A stand-in for `program` on this machine, which records its arguments and exits with `code`. */
export function onHost(w: World, program: string, code: number): void {
  write(path.join(w.github.bin, program), `#!/bin/sh\necho "$*" >> "${w.dir}/${program}.log"\nexit ${code}\n`, 0o755);
}

/** Changes a setting of the installed board.conf. */
export function setting(w: World, name: string, value: string): void {
  const conf = path.join(w.board, "scripts", "board.conf");
  const text = fs.readFileSync(conf, "utf8");
  const next = text.replace(new RegExp(`^${name}=.*$`, "m"), `${name}="${value}"`);
  assert.notEqual(next, text);
  fs.writeFileSync(conf, next);
}


/** A stand-in dpkg-query that records each package asked about: `installed` for zlib1g-dev, exit 1 for libseccomp-dev, else `not-installed`; with `code`, only that exit. */
export function dpkgQuery(w: World, code?: number): void {
  const answer = code !== undefined
    ? `exit ${code}`
    : `case "$3" in zlib1g-dev) printf installed ;; libseccomp-dev) echo "dpkg-query: no packages found matching $3" >&2; exit 1 ;; *) printf not-installed ;; esac`;
  write(path.join(w.github.bin, "dpkg-query"), `#!/bin/sh\necho "$*" >> "${w.dir}/dpkg-query.log"\n${answer}\n`, 0o755);
}

/** Every file under `dir` with its text. */
export function tree(dir: string): Record<string, string> {
  const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile());
  return Object.fromEntries(files.sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A process that ended and nobody waited for is still listed.
    return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

export async function until(done: () => boolean): Promise<void> {
  for (const stop = Date.now() + 30_000; !done(); ) {
    assert.ok(Date.now() < stop, "waited 30 s");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
