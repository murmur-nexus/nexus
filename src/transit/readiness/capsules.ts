// The rosters a preset binds (ADR 0022: every model stage binds a roster folder), one entry
// per distinct roster folder, each with the stages and tracks that run it and the folder
// `mur doctor` checks it from. Mur's doctor takes no manifest flag: it checks the murmur.yaml
// or roster.yaml in its working folder, so a member manifest whose file has another name is
// checked from a temporary folder holding a copy under the name doctor reads.

import { realpathSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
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
  /** `roster:<real dir>`. */
  key: string;
  kind: "roster";
  /** `roster <dir>`; relative to the project when inside it. */
  label: string;
  /** The roster folder, real and absolute. */
  path: string;
  /** The folder doctor runs in: the roster folder. */
  dir: string;
  /** In preset order. */
  addresses: CapsuleAddress[];
}

/**
 * What `inDoctorFolder` checks: a bound roster, in its folder, or one member's manifest
 * (`capsule`), in its own folder when it is named murmur.yaml, else from a temporary copy.
 */
export type DoctorSubject = { kind: "roster"; path: string; dir: string } | { kind: "capsule"; path: string; dir: string | null };

/** The manifest `file` as doctor checks it: in its own folder when it is named murmur.yaml, else from a temporary copy. */
export function manifestSubject(file: string): DoctorSubject {
  const abs = path.resolve(file);
  return { kind: "capsule", path: abs, dir: path.basename(abs) === "murmur.yaml" ? path.dirname(abs) : null };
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

/** Every roster the preset's stages and tracks run, in the order first bound; script and empty stages bind none. */
export function boundCapsules(preset: Preset, projectDir: string): BoundCapsule[] {
  const byKey = new Map<string, BoundCapsule>();
  const bind = (executor: Executor, at: CapsuleAddress) => {
    if (executor.type !== "roster") return;
    const roster = executor.roster;
    const dir = real(roster.dir);
    const capsule: BoundCapsule = { key: `roster:${dir}`, kind: "roster", label: `roster ${shownPath(path.resolve(roster.dir), projectDir)}`, path: dir, dir, addresses: [] };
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
 * temporary folder holding a `murmur.yaml` copy of its manifest, removed once `fn` settles.
 */
export async function inDoctorFolder<T>(capsule: DoctorSubject, fn: (dir: string) => Promise<T>): Promise<T> {
  if (capsule.dir !== null) return fn(capsule.dir);
  const dir = await mkdtemp(path.join(os.tmpdir(), "nexus-readiness-"));
  try {
    await copyFile(capsule.path, path.join(dir, "murmur.yaml"));
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
