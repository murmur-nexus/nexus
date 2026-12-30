// Opening a packed preset (`<name>-<version>.mur.zip`) for `preset install`,
// `preset needs` and `preset verify --package`. Before anything reads a value, the archive is
// checked whole: the `.sha256` beside it when there is one, every entry under mur's rules
// (zip.ts), its root `murmur.yaml` (`runtime: preset`), and both generated entries made again
// from the other files (summary.ts) and compared byte for byte, so an archive edited after it
// was packed is refused. A summary packed by nexus 0.7 or 0.8 is compared with what those wrote.
// Only then are its files written to a temporary folder, read there as the package folder they
// were packed from. `release()` removes that folder.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";

import { errorMessage } from "../../util.js";
import { PACKAGE_FILE, PackageError, parsePackageText, readPackage, type PresetPackage } from "./manifest.js";
import { ARTIFACT_MANIFEST, presetArtifactManifest, presetSummary, SUMMARY_FILE, type Json } from "./summary.js";
import { readZip } from "./zip.js";

/** The file name ending of a packed preset. */
export const ARCHIVE_SUFFIX = ".mur.zip";
/** The prefix of the temporary folder an archive's files are read from. */
export const ARCHIVE_TEMP_PREFIX = "nexus-preset-";

/**
 * An archive opened as its package. `permissions` holds what each capsule may do, by its
 * manifest's path in the package, from the summary made again from the archive's files, never
 * from the packed one.
 */
export type OpenedArchive = { ok: true; pkg: PresetPackage; permissions: ReadonlyMap<string, Json>; release(): void } | { ok: false; problems: string[] };

/** `<name>-<version>.mur.zip`: the archive's file name. */
export function archiveName(name: string, version: string): string {
  return `${name}-${version}${ARCHIVE_SUFFIX}`;
}

/** The first line at which `a` and `b` differ, as `line <n>: <packed> / <made>`. */
function firstDifference(packed: string, made: string): string {
  const a = packed.split("\n");
  const b = made.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      const show = (l: string | undefined) => (l === undefined ? "(no line)" : JSON.stringify(l.length > 160 ? `${l.slice(0, 160)}…` : l));
      return `line ${i + 1} is ${show(a[i])} in the archive, ${show(b[i])} from its files`;
    }
  }
  return "they differ in bytes that are not lines";
}

/** Whether the packed summary `text` lists a `question` on its settings, which a nexus after 0.11.0 writes and no earlier one does. */
function hasQuestions(text: string): boolean {
  try {
    const doc = JSON.parse(text) as { settings?: unknown };
    return Array.isArray(doc.settings) && doc.settings.some((s) => typeof s === "object" && s !== null && Object.hasOwn(s, "question"));
  } catch {
    return false;
  }
}

/** Whether the packed summary `text` has the key `stages`, which nexus 0.9.0 and later write and no earlier one does. */
function hasStages(text: string): boolean {
  try {
    const doc: unknown = JSON.parse(text);
    return typeof doc === "object" && doc !== null && Object.hasOwn(doc, "stages");
  } catch {
    return false;
  }
}

/** Whether the packed summary `text` lists a merge queue without `concurrency`, as nexus 0.14.0 to 0.16.0 wrote it. */
export function hasOlderMergeQueues(text: string): boolean {
  try {
    const doc = JSON.parse(text) as { merge_queues?: unknown };
    return Array.isArray(doc.merge_queues) && doc.merge_queues.some((q) => typeof q === "object" && q !== null && !Object.hasOwn(q, "concurrency"));
  } catch {
    return false;
  }
}

/**
 * Opens the packed preset `file` (absolute). `expect` is the package a store reference names;
 * an archive of another name or version is refused. Refused, with every problem and nothing
 * left behind, unless the archive is exactly what `preset pack` makes of its files.
 */
export function openPresetArchive(file: string, expect: { name: string; version: string } | null): OpenedArchive {
  const refuse = (...problems: string[]): OpenedArchive => ({ ok: false, problems });
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    return refuse(`${file}: cannot be read: ${errorMessage(err)}`);
  }

  // 1. The digest mur stores beside it.
  const base = path.basename(file);
  if (base.endsWith(ARCHIVE_SUFFIX)) {
    const digestFile = path.join(path.dirname(file), `${base.slice(0, -ARCHIVE_SUFFIX.length)}.sha256`);
    let recorded: string | null = null;
    try {
      recorded = fs.readFileSync(digestFile, "utf8").trim().split(/\s+/)[0].toLowerCase();
    } catch {
      recorded = null;
    }
    if (recorded !== null) {
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (recorded !== actual) return refuse(`${file}: its sha256 is ${actual}, but ${digestFile} records ${recorded || "nothing"}; the archive changed after it was stored`);
    }
  }

  // 2. Every entry.
  const read = readZip(bytes);
  if (!read.ok) return refuse(`${file}: ${read.problem}`);
  const entries = new Map(read.entries.map((e) => [e.name, e]));

  // 3. What mur reads, and the package.
  const packedManifest = entries.get(ARTIFACT_MANIFEST);
  if (packedManifest === undefined) return refuse(`${file}: the archive holds no ${ARTIFACT_MANIFEST}; it is not a packed preset`);
  let runtime: unknown;
  try {
    const doc: unknown = parse(packedManifest.bytes.toString("utf8"), { logLevel: "silent" });
    runtime = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>).runtime : undefined;
  } catch {
    runtime = undefined;
  }
  if (runtime !== "preset") return refuse(`${file}: its ${ARTIFACT_MANIFEST} declares runtime ${runtime === undefined ? "nothing" : JSON.stringify(runtime)}, not preset; it is not a packed preset`);
  const packageYaml = entries.get(PACKAGE_FILE);
  if (packageYaml === undefined) return refuse(`${file}: the archive holds no ${PACKAGE_FILE}`);

  // 4. Both generated entries, made again from the other files.
  let pkg: PresetPackage;
  try {
    pkg = parsePackageText(packageYaml.bytes.toString("utf8"), PACKAGE_FILE, "/preset");
  } catch (err) {
    if (err instanceof PackageError) return refuse(...err.problems.map((p) => `${file}: ${p}`));
    throw err;
  }
  if (pkg.version === null) return refuse(`${file}: ${PACKAGE_FILE} names no version`);
  const madeManifest = presetArtifactManifest(pkg);
  const packedManifestText = packedManifest.bytes.toString("utf8");
  if (packedManifestText !== madeManifest) {
    return refuse(`${file}: ${ARTIFACT_MANIFEST} does not match ${PACKAGE_FILE}: ${firstDifference(packedManifestText, madeManifest)}`);
  }
  const files = new Map<string, Buffer>();
  for (const e of read.entries) if (e.name !== ARTIFACT_MANIFEST && e.name !== SUMMARY_FILE) files.set(e.name, e.bytes);
  const packedSummary = entries.get(SUMMARY_FILE);
  if (packedSummary === undefined) return refuse(`${file}: the archive holds no ${SUMMARY_FILE}; it is not a packed preset`);
  const summary = presetSummary(files);
  if (!summary.ok) return refuse(...summary.problems.map((p) => `${file}: ${p}`));
  const packedSummaryText = packedSummary.bytes.toString("utf8");
  const madeSummaryText = !hasStages(packedSummaryText) ? summary.earlierText : hasQuestions(packedSummaryText) ? (hasOlderMergeQueues(packedSummaryText) ? summary.queueEarlierText : summary.text) : summary.priorText;
  if (packedSummaryText !== madeSummaryText) {
    return refuse(`${file}: ${SUMMARY_FILE} does not match the package's files: ${firstDifference(packedSummaryText, madeSummaryText)}`);
  }

  // 5. The package the reference names.
  if (expect !== null && (pkg.name !== expect.name || pkg.version !== expect.version)) {
    return refuse(`${file}: the reference names ${expect.name}@${expect.version}, but the archive holds ${pkg.name} ${pkg.version}`);
  }

  // 6–7. The files, in a folder of their own, read as the package.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), ARCHIVE_TEMP_PREFIX)));
  const release = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    for (const e of read.entries) {
      if (e.name === ARTIFACT_MANIFEST || e.name === SUMMARY_FILE) continue;
      const target = path.join(dir, ...e.name.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, e.bytes, { mode: e.executable ? 0o755 : 0o644, flag: "wx" });
      fs.chmodSync(target, e.executable ? 0o755 : 0o644);
    }
    return { ok: true, pkg: readPackage(dir), permissions: summary.permissions, release };
  } catch (err) {
    release();
    if (err instanceof PackageError) return refuse(...err.problems);
    return refuse(`${file}: its files cannot be unpacked: ${errorMessage(err)}`);
  }
}
