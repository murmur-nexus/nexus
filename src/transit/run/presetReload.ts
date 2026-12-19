import { createHash } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { fillPresetMachineValues, formatIssue, loadPresetText, PresetLoadError, type Preset, type PresetIssue } from "../preset/index.js";
import { errorMessage, line } from "../../util.js";

// How `nexus transit daemon` sees an edited preset: before each pass it reads
// the preset file, and loads it only when its bytes differ from the last bytes
// it examined. Only the preset file is read for this: a template, manifest or
// roster it names is seen again only when the preset file's bytes change too. The
// digest also covers this machine's values for the machine placeholders an install left
// in the file, so a reinstall that changes only such a value reloads the preset.

export type PresetCheck =
  | { kind: "unchanged" }
  | { kind: "reloaded"; preset: Preset; warnings: PresetIssue[] }
  | { kind: "rejected"; issues: PresetIssue[] };

export interface PresetReloader {
  readonly file: string;
  /** Reads the file once; loads it when its digest differs from the one last examined. Never rejects. */
  check(): Promise<PresetCheck>;
  /** The digest last examined, whether its load passed or failed. */
  examined(): string;
  /** Takes `digest` as examined, for bytes loaded elsewhere: the next check loads only other bytes. */
  markExamined(digest: string): void;
}

export interface PresetReloaderOptions {
  /** Absolute path of the preset file. */
  file: string;
  /** presetDigest of the bytes the preset in force was loaded from. */
  seen: string;
}

function digestOf(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** The digest of the preset `file` read as `bytes`: of the bytes alone, or of the bytes and this machine's values when the text uses machine placeholders. */
function presetBytesDigest(bytes: Buffer, file: string): string {
  const machine = fillPresetMachineValues(bytes.toString("utf8"), file).machineDigest;
  if (machine === null) return digestOf(bytes);
  return `sha256:${createHash("sha256").update(bytes).update(`\0machine:${machine}`).digest("hex")}`;
}

function unreadable(err: unknown): string {
  return `unreadable:${(err as NodeJS.ErrnoException | null)?.code ?? "unknown"}`;
}

function message(err: unknown): string {
  return errorMessage(err);
}

/**
 * `sha256:<hex>` of the file's bytes (with this machine's values for the machine
 * placeholders it uses), or `unreadable:<errno code>` when it cannot be read.
 */
export function presetDigest(file: string): string {
  try {
    return presetBytesDigest(fs.readFileSync(file), file);
  } catch (err) {
    return unreadable(err);
  }
}

/** Reads `file` once and loads it, whatever its digest: the digest of the bytes read, and what the load gave. Never rejects. */
export async function loadPresetFile(file: string): Promise<{ digest: string; check: Exclude<PresetCheck, { kind: "unchanged" }> }> {
  const fileIssue = (text: string) => ({ kind: "rejected" as const, issues: [{ file, field: "(file)", message: text }] });
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (err) {
    return { digest: unreadable(err), check: fileIssue(`the preset cannot be read: ${message(err)}`) };
  }
  const digest = presetBytesDigest(bytes, file);
  try {
    const loaded = await loadPresetText(bytes.toString("utf8"), { file, baseDir: path.dirname(file) });
    return { digest, check: { kind: "reloaded", preset: loaded.preset, warnings: loaded.warnings } };
  } catch (err) {
    if (err instanceof PresetLoadError) return { digest, check: { kind: "rejected", issues: [...err.issues] } };
    return { digest, check: fileIssue(message(err)) };
  }
}

export function presetReloader(opts: PresetReloaderOptions): PresetReloader {
  const { file } = opts;
  // The digest last examined, whether its load passed or failed.
  let examined = opts.seen;

  return {
    file,
    examined: () => examined,
    markExamined(digest) {
      examined = digest;
    },
    async check(): Promise<PresetCheck> {
      const digest = presetDigest(file);
      if (digest === examined) return { kind: "unchanged" };
      const loaded = await loadPresetFile(file);
      examined = loaded.digest;
      return loaded.check;
    },
  };
}

/**
 * What the daemon does with a check of its preset file before a pass: a preset
 * that loaded is used from then on and said on stdout; one that did not is
 * said on stderr, and the preset in force stays. A `usePreset` that returns
 * false declines a loaded preset, having said why itself: nothing more is said.
 */
export function applyPresetCheck(
  check: PresetCheck,
  file: string,
  engine: { usePreset(preset: Preset, warnings?: readonly PresetIssue[]): boolean | void },
  io: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream },
): void {
  switch (check.kind) {
    case "unchanged":
      return;
    case "reloaded":
      if (engine.usePreset(check.preset, check.warnings) === false) return;
      for (const warning of check.warnings) line(io.stderr, `warning: ${formatIssue(warning)}`);
      line(io.stdout, `${"preset".padEnd(10)} reloaded from ${file}`);
      return;
    case "rejected":
      for (const issue of check.issues) line(io.stderr, formatIssue(issue));
      line(io.stderr, `nexus transit daemon: the preset ${file} did not load; the preset loaded before stays in force`);
      return;
  }
}
