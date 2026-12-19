// The capsules a preset binds, one entry per distinct capsule, each with the stages
// and tracks that run it and the folder `mur doctor` checks it from. Mur's doctor
// takes no manifest flag: it checks the murmur.yaml or roster.yaml in its working
// folder, so a capsule whose file has another name is checked from a temporary
// folder holding a copy under the name doctor reads.

import { realpathSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Executor, Preset } from "../preset/index.js";

/** One stage, or one `Stage.track`, that runs a capsule. */
export interface CapsuleAddress {
  /** The stage name, or `Stage.track`. */
  address: string;
  stage: string;
  track: string | null;
}

export interface BoundCapsule {
  /** `manifest:<abs path>`, `roster:<real dir>` or `installed:<capsule>@<version>`. */
  key: string;
  kind: "manifest" | "roster" | "installed";
  /** `manifest <path>`, `roster <dir>` or `capsule <capsule>@<version>`; a path relative to the project when inside it. */
  label: string;
  /** The manifest file or roster folder, absolute; null for an installed capsule. */
  path: string | null;
  /** The folder doctor runs in; null when it runs in a temporary folder made for it. */
  dir: string | null;
  /** In preset order. */
  addresses: CapsuleAddress[];
  /** For an installed capsule. */
  installed?: { capsule: string; version: string };
}

/** What `inDoctorFolder` reads of a capsule. */
export type DoctorSubject = Pick<BoundCapsule, "kind" | "path" | "dir" | "installed">;

/** The manifest `file` as doctor checks it: in its own folder when it is named murmur.yaml, else from a temporary copy. */
export function manifestSubject(file: string): DoctorSubject {
  const abs = path.resolve(file);
  return { kind: "manifest", path: abs, dir: path.basename(abs) === "murmur.yaml" ? path.dirname(abs) : null };
}

/** The one-member roster.yaml that asks mur doctor about an installed capsule. */
export function probeRosterYaml(capsule: string, version: string): string {
  return `roster_version: 1\nmembers:\n  - name: probe\n    capsule: ${capsule}\n    version: ${JSON.stringify(version)}\n    entry: true\n`;
}

/** `file` relative to `projectDir` when inside it, else absolute. */
export function shownPath(file: string, projectDir: string): string {
  const rel = path.relative(path.resolve(projectDir), file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
}

function real(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** Every capsule the preset's stages and tracks run, in the order first bound; script and empty stages bind none. */
export function boundCapsules(preset: Preset, projectDir: string): BoundCapsule[] {
  const byKey = new Map<string, BoundCapsule>();
  const bind = (executor: Executor, at: CapsuleAddress) => {
    if (executor.type !== "roster") return;
    const roster = executor.roster;
    let capsule: BoundCapsule;
    if (roster.kind === "manifest") {
      const abs = path.resolve(roster.manifest);
      capsule = {
        key: `manifest:${abs}`,
        label: `manifest ${shownPath(abs, projectDir)}`,
        ...manifestSubject(abs),
        addresses: [],
      };
    } else if (roster.kind === "roster") {
      const dir = real(roster.dir);
      capsule = { key: `roster:${dir}`, kind: "roster", label: `roster ${shownPath(path.resolve(roster.dir), projectDir)}`, path: dir, dir, addresses: [] };
    } else {
      const named = `${roster.capsule}@${roster.version}`;
      capsule = {
        key: `installed:${named}`,
        kind: "installed",
        label: `capsule ${named}`,
        path: null,
        dir: null,
        addresses: [],
        installed: { capsule: roster.capsule, version: roster.version },
      };
    }
    const known = byKey.get(capsule.key);
    if (known !== undefined) known.addresses.push(at);
    else {
      capsule.addresses.push(at);
      byKey.set(capsule.key, capsule);
    }
  };
  for (const stage of preset.stages) {
    const work = stage.work;
    if (work.kind === "single") bind(work.executor, { address: stage.name, stage: stage.name, track: null });
    else if (work.kind === "tracks") {
      for (const track of work.tracks) bind(track.executor, { address: track.address, stage: stage.name, track: track.name });
    }
  }
  return [...byKey.values()];
}

/**
 * Runs `fn` with the folder doctor checks `capsule` from: its own folder, or a fresh
 * temporary folder holding a `murmur.yaml` copy of its manifest or the probe roster of
 * an installed capsule, removed once `fn` settles.
 */
export async function inDoctorFolder<T>(capsule: DoctorSubject, fn: (dir: string) => Promise<T>): Promise<T> {
  if (capsule.dir !== null) return fn(capsule.dir);
  const dir = await mkdtemp(path.join(os.tmpdir(), "nexus-readiness-"));
  try {
    if (capsule.kind === "manifest") await copyFile(capsule.path!, path.join(dir, "murmur.yaml"));
    else await writeFile(path.join(dir, "roster.yaml"), probeRosterYaml(capsule.installed!.capsule, capsule.installed!.version));
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
