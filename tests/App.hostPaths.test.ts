// A local launch asks `mur run --explain-scope --json` which host folders murmur's global
// config lends it — with nexus's own HOME, on the manifest launch() gets — and shows them
// all in one header line, under the same HOME it launches with. A report that
// cannot be read is a warning, and the launch goes ahead. A capsule nexus did not launch
// is never asked about.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  getLastLaunchHome,
  getLastLaunchManifestPath,
  getLaunchCallCount,
  getConnectCallCount,
  launchApp,
  resetFakeCapsuleScripts,
  scriptLaunchHook,
} from "./support/streamHarness.js";
import { installMurStub, type InstalledMurStub, type StubHostPath } from "./support/murStub.js";
import { readReportedHostPaths } from "../src/hostPaths.js";
import { overlayManifestPath } from "../src/manifestOverlay.js";
import { renderCapsuleHeader } from "../src/screens/SessionScreen.js";
import { stripAnsi } from "../src/tui/utils.js";

const MANIFEST = `name: hp-capsule
version: "1.0.0"
capabilities:
  containment: advisory
`;

type Warning = { title: string; detail: string };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function stub(): InstalledMurStub {
  const s = installMurStub();
  cleanups.push(() => s.restore());
  return s;
}

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-hostpaths-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A project folder holding MANIFEST, and the paths launch() may get for it. */
function project(): { dir: string; manifestPath: string; candidates: string[] } {
  const dir = scratch();
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, MANIFEST);
  return { dir, manifestPath, candidates: [manifestPath, overlayManifestPath(manifestPath)] };
}

async function settled(appAny: { sessionScreen: unknown; errorScreen: unknown }): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!appAny.sessionScreen && !appAny.errorScreen) {
    if (Date.now() > deadline) throw new Error("the launch did not settle");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Launches with the real readReportedHostPaths against the stub mur first on $PATH. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function launchLocal(dir: string, manifestPath: string): Promise<{ appAny: any; warnings: Warning[]; header: string[] }> {
  const { app, tui } = await launchApp({ manifestPath, workdir: dir, readHostPaths: readReportedHostPaths });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;
  cleanups.push(() => {
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });
  await settled(appAny);
  assert.equal(appAny.errorScreen, null, "the session mounts");
  const header = renderCapsuleHeader(appAny.capsule, dir, appAny.scope, tui.width).map((row: string) => stripAnsi(row));
  return { appAny, warnings: [...appAny.launchWarnings] as Warning[], header };
}

function hostPathRows(header: string[]): string[] {
  return header.filter((row) => row.includes("host paths:"));
}

describe("a local launch shows the host paths mur reports", () => {
  test("(a) one ~/ entry and one absolute: one header line, nothing linked, asked and launched under nexus's HOME", async () => {
    resetFakeCapsuleScripts();
    const s = stub();
    const { dir, manifestPath, candidates } = project();
    const lent = scratch();
    const cargo = path.join(lent, "cargo");
    const gh = path.join(lent, "gh");
    fs.mkdirSync(cargo);
    fs.mkdirSync(gh);
    const rows: StubHostPath[] = [
      { path: cargo, declared: "~/.cargo", access: "read-write", mechanism: "landlock", credential_location: null },
      { path: gh, declared: gh, access: "read", mechanism: "landlock", credential_location: null },
    ];
    for (const key of candidates) s.setExplainScope(key, { hostPaths: rows });

    let homeAtLaunch: string | undefined;
    scriptLaunchHook(() => {
      homeAtLaunch = process.env.HOME;
    });

    const nexusHome = process.env.HOME;
    const { warnings, header } = await launchLocal(dir, manifestPath);

    // The header: exactly one host paths line, both entries in murmur's order.
    const line = `host paths: ${cargo} (read-write), ${gh} (read)`;
    const text = header.map((row) => row.replace(/[│╭╮╰╯─]/g, "").trim()).join(" ");
    assert.equal(text.split("host paths:").length - 1, 1, text);
    assert.ok(text.includes(line), text);
    assert.deepEqual(warnings.filter((w) => w.title.startsWith("Host folder")), []);

    // At launch(): the HOME is nexus's own, so `~/.cargo` is the folder mur reported and
    // nothing is placed anywhere.
    assert.equal(homeAtLaunch, nexusHome);
    assert.equal(getLastLaunchHome(), nexusHome);

    // Asked once, on the launch manifest, with --workdir, under nexus's own HOME.
    const launched = getLastLaunchManifestPath()!;
    assert.deepEqual(s.explainScopeCalls(), [["run", "--explain-scope", "--json", `--manifest=${path.resolve(launched)}`, `--workdir=${dir}`]]);
    assert.deepEqual(s.explainScopeHomes(), [nexusHome ?? null]);
  });

  test("(b) host_paths: [], no key, or the default answer: no line, no warning", async () => {
    for (const answer of [{ hostPaths: [] }, { stateStores: [] }, undefined]) {
      resetFakeCapsuleScripts();
      const s = stub();
      const { dir, manifestPath, candidates } = project();
      if (answer !== undefined) for (const key of candidates) s.setExplainScope(key, answer);

      const { appAny, warnings, header } = await launchLocal(dir, manifestPath);
      assert.deepEqual(hostPathRows(header), [], JSON.stringify(answer));
      assert.equal(appAny.scope.hostPaths, undefined);
      assert.deepEqual(warnings.filter((w) => w.title.startsWith("Host folder")), []);
      assert.equal(s.explainScopeCalls().length, 1);
      assert.equal(getLastLaunchHome(), process.env.HOME);
    }
  });

  test("(c) mur refuses to explain the scope: the launch still happens, behind one warning, with no line", async () => {
    resetFakeCapsuleScripts();
    const s = stub();
    const { dir, manifestPath, candidates } = project();
    for (const key of candidates) s.setExplainScope(key, { exit: 1, stderr: "error[E-MAN-001]: something mur says\n" });

    const { warnings, header } = await launchLocal(dir, manifestPath);
    assert.equal(getLaunchCallCount(), 1);
    assert.deepEqual(hostPathRows(header), []);
    const ours = warnings.filter((w) => w.title === "Host folders not read");
    assert.equal(ours.length, 1, JSON.stringify(warnings));
    assert.match(ours[0].detail, /E-MAN-001/);
  });
});

describe("a capsule nexus did not launch is never asked about", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function connectOnly(opts: Record<string, unknown>): Promise<any> {
    resetFakeCapsuleScripts();
    let asked = 0;
    const { app, tui } = await launchApp({
      workdir: "/test/workdir",
      readHostPaths: async () => {
        asked++;
        return { kind: "reported", paths: [{ path: "/x", declared: "/x", access: "read", mechanism: "none", credentialLocation: null }] };
      },
      ...opts,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    cleanups.push(() => {
      if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
    });
    await settled(appAny);
    assert.equal(asked, 0);
    assert.equal(getConnectCallCount(), 1);
    assert.equal(getLaunchCallCount(), 0);
    assert.equal(appAny.scope.hostPaths, undefined);
    const header = renderCapsuleHeader(appAny.capsule, "/test/workdir", appAny.scope, tui.width).map((row: string) => stripAnsi(row));
    assert.deepEqual(hostPathRows(header), []);
    return appAny;
  }

  const target = { url: "http://127.0.0.1:9", sessionId: "ses_hp", pid: 2147483647, processStart: "1" };

  test("(d) --url", async () => {
    await connectOnly({ url: "http://127.0.0.1:9" });
  });

  test("(d) attach", async () => {
    await connectOnly({ attach: target });
  });

  test("(d) watch", async () => {
    await connectOnly({ watch: { target, member: "worker", formationId: null, onDetach: () => {} } });
  });
});
