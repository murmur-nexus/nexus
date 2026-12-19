// Addresses name a place on the board: `Stage`, or `Stage.track`
// (docs/archive/transit/transit-patterns-analysis.md, "Addresses"). A preset writes them by name
// only, because stage numbers change when stages are reordered. The same form is the board's
// lease key (ADR 0017 b).

import { q } from "./errors.js";
import type { Preset, ResolvedAddress, Stage, TrackMode, WorkspaceProvider } from "./types.js";

/** `Stage`, or `Stage.track` for a track: exactly the board's `Lease.track` form. */
export function addressOf(stage: string, track?: string | null): string {
  return track === undefined || track === null ? stage : `${stage}.${track}`;
}

/** Splits on the last `.`; stage names hold no `.`, so that is the only one in a well-formed address. */
export function parseAddress(text: string): { stage: string; track: string | null } {
  const dot = text.lastIndexOf(".");
  return dot === -1 ? { stage: text, track: null } : { stage: text.slice(0, dot), track: text.slice(dot + 1) };
}

/** What resolution needs to know of a stage. `name` is null for a stage whose name is unusable. */
export interface AddressableStage {
  name: string | null;
  index: number;
  tracks: { mode: TrackMode; names: string[]; defaultTrack: string | null } | null;
}

export type AddressResolution = { ok: true; to: ResolvedAddress } | { ok: false; message: string };

function list(names: readonly string[]): string {
  return names.map(q).join(", ");
}

/**
 * `bareBranch` says what a bare branch stage resolves to: `"default"` (the
 * default) its `default_track`, refused when it has none; `"stage"` the stage
 * itself with `track: null`, for `keep_track`, which picks the track at run time.
 */
export function resolveIn(
  stages: readonly AddressableStage[],
  text: string,
  opts: { bareBranch?: "default" | "stage" } = {},
): AddressResolution {
  if (text === "") return { ok: false, message: "an address names a stage, or a stage and one of its tracks (Stage.track)" };
  const parsed = parseAddress(text);
  if (/^\d+$/.test(parsed.stage)) {
    return {
      ok: false,
      message: `${q(text)}: stage numbers are not accepted in a preset; name the stage, because numbers change when stages are reordered`,
    };
  }
  const stage = stages.find((s) => s.name === parsed.stage);
  if (stage === undefined || stage.name === null) {
    const names = stages.flatMap((s) => (s.name === null ? [] : [s.name]));
    let message = `${q(text)} is not a stage or track in this preset (stages: ${list(names)})`;
    const lower = parsed.stage.toLowerCase();
    const near = names.find((n) => n.toLowerCase() === lower);
    if (near !== undefined) message += `; did you mean ${q(addressOf(near, parsed.track))}?`;
    return { ok: false, message };
  }

  const name = stage.name;
  if (parsed.track !== null) {
    if (stage.tracks === null) {
      return { ok: false, message: `${q(text)} names a track, but stage ${q(name)} has no tracks; address it as ${q(name)}` };
    }
    if (stage.tracks.mode === "fan_out") {
      return { ok: false, message: "a fan_out stage runs every track; address the stage, not one track" };
    }
    if (!stage.tracks.names.includes(parsed.track)) {
      return {
        ok: false,
        message: `${q(text)}: stage ${q(name)} has no track ${q(parsed.track)} (tracks: ${list(stage.tracks.names)})`,
      };
    }
    return { ok: true, to: { stage: name, stageIndex: stage.index, track: parsed.track, address: addressOf(name, parsed.track) } };
  }

  if (stage.tracks?.mode === "branch" && opts.bareBranch !== "stage") {
    const fallback = stage.tracks.defaultTrack;
    if (fallback === null) {
      return {
        ok: false,
        message: `${q(name)} is a branch stage; name one of its tracks (${list(stage.tracks.names)}) or give it default_track`,
      };
    }
    return { ok: true, to: { stage: name, stageIndex: stage.index, track: fallback, address: addressOf(name, fallback) } };
  }
  return { ok: true, to: { stage: name, stageIndex: stage.index, track: null, address: name } };
}

/** Resolves a name-form address against a loaded preset, as an exit in it would be. */
export function resolveAddress(preset: Preset, text: string): AddressResolution {
  return resolveIn(
    preset.stages.map((s) => ({
      name: s.name,
      index: s.index,
      tracks:
        s.work.kind === "tracks"
          ? { mode: s.work.mode, names: s.work.tracks.map((t) => t.name), defaultTrack: s.work.defaultTrack }
          : null,
    })),
    text,
  );
}

/**
 * The stage and track `<stage>[.<track>]` names, as a person's move reads it:
 * a branch stage needs a track or a `default_track`, a fan-out stage takes
 * none, and the address must resolve in the preset. `mv`, `restart` and the
 * needs list's restart check share it; `line` is the refusal they print.
 */
export function stageTarget(preset: Preset, address: string): { to: Stage; toTrack: string | null } | { line: string } {
  const parsed = parseAddress(address);
  const named = preset.stages.find((s) => s.name === parsed.stage);
  if (named !== undefined && named.work.kind === "tracks") {
    if (named.work.mode === "branch" && parsed.track === null && named.work.defaultTrack === null) {
      const example = named.work.tracks[0]?.name ?? "track";
      return { line: `stage "${named.name}" routes by track and names no default_track; name the track: ${named.name}.${example}` };
    }
    if (named.work.mode === "fan_out" && parsed.track !== null) {
      return { line: `stage "${named.name}" runs every track at once; move the card to "${named.name}"` };
    }
  }
  const resolved = resolveAddress(preset, address);
  if (!resolved.ok) return { line: resolved.message };
  return { to: preset.stages[resolved.to.stageIndex], toTrack: resolved.to.track };
}

/** The provider a card entering `stage` on `track` would provision from: the track's, else the stage's. */
export function providerAt(stage: Stage, track: string | null): WorkspaceProvider {
  if (stage.work.kind === "tracks" && track !== null) {
    const found = stage.work.tracks.find((t) => t.name === track);
    if (found !== undefined) return found.effectiveWorkspaceProvider;
  }
  return stage.effectiveWorkspaceProvider;
}
