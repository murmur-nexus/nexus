// Shared by the `prove --live` package-install tests (tests/transitProve.liveInstall*.test.ts):
// the research preset as a package, a murmur.lock builder, the editor capsule's pins, and
// per-test hooks that put a stand-in mur on $PATH and give each case an empty $TMPDIR.
import { after, afterEach, beforeEach } from "node:test";
import fs from "node:fs";
import path from "node:path";

import { stringify as stringifyYaml } from "yaml";

import type { TransitCliIo } from "../../src/transit/command.js";
import { installMurStub, type InstalledMurStub } from "./murStub.js";
import { removeJudgeStores, standInJudge } from "./proveJudge.js";
import { freshDir, removeMade, restoreTmp, useEmptyTmp } from "./prove.js";

export const RESEARCH = path.resolve(import.meta.dirname, "..", "..", "presets", "transit", "research");
export const EDITOR_MANIFEST = fs.readFileSync(path.join(RESEARCH, "capsules", "editor-agent", "murmur.yaml"), "utf8");
export const REG_006 =
  "error[E-REG-006]: could not look up murmur/tool-report: github:murmur/murmur-artifacts did not answer — request failed: io: Connection refused";
/** What capsules/editor-agent/murmur.yaml pins, in manifest order. */
export const EDITOR_REFS = [
  "murmur/driver-claude-code@0.11.0",
  "murmur/tool-report@0.9.0",
  "murmur/tool-read@0.5.0",
  "murmur/tool-write@0.5.0",
  "murmur/tool-edit@0.5.0",
  "murmur/tool-find@0.5.0",
];

export type StandInJudge = ReturnType<typeof standInJudge>;

/** The research preset as a package with no parameters, in a folder of its own. */
export function researchPackage(): string {
  const pkg = path.join(freshDir("nexus-prove-pkg-"), "research-pkg");
  fs.cpSync(RESEARCH, pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.yaml"), stringifyYaml({ format: 1, name: "research-pkg", version: "0.1.0", preset: "preset.yaml", parameters: [] }));
  return pkg;
}

/** A murmur.lock as mur writes it, pinning each name at its version. */
export function lockText(pins: Record<string, string>): string {
  return `lock_version: 3\nartifacts:\n${Object.entries(pins)
    .map(([name, v]) => `- name: ${name}\n  resolved_version: ${v}\n  sha256:\n    any: ${"0".repeat(64)}\n`)
    .join("")}`;
}

export function judgeIo(j: StandInJudge): Partial<TransitCliIo> {
  return { proveLauncher: j.launcher, proveReports: j.store.reader };
}

export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface LiveInstallCase {
  /** The stand-in mur of the running test. */
  stub: InstalledMurStub;
  /** The running test's empty $TMPDIR, once `judgeThenTmp` or `emptyTmp` made it. */
  tmp: string;
  /** A stand-in judge, then a fresh empty $TMPDIR: the judge's report store and the stub's folder live outside it. */
  judgeThenTmp(): StandInJudge;
  /** A fresh empty $TMPDIR, after any judges the test made. */
  emptyTmp(): string;
}

/** Registers the hooks: a stand-in mur per test, $TMPDIR and $PATH put back after it, judges and folders removed at the end. */
export function liveInstallHooks(): LiveInstallCase {
  const c = {
    stub: null as unknown as InstalledMurStub,
    tmp: "",
    judgeThenTmp() {
      const j = standInJudge();
      c.tmp = useEmptyTmp();
      return j;
    },
    emptyTmp() {
      c.tmp = useEmptyTmp();
      return c.tmp;
    },
  };
  beforeEach(() => {
    c.stub = installMurStub();
  });
  afterEach(() => {
    restoreTmp();
    c.stub.restore();
  });
  after(() => {
    removeJudgeStores();
    removeMade();
  });
  return c;
}
