// A packed preset for tests: filed in a mur store as `mur install -g` files it, and archives
// changed after they were packed. No `mur` runs.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../../src/transit/cli.js";
import { summaryJson, type Json } from "../../src/transit/presetPackage/summary.js";
import { readZip, writeZip, type ZipEntry } from "../../src/transit/presetPackage/zip.js";
import { demoPackage, writePackage, type PackageFiles } from "./targetLibrary.js";

/** Files `bytes` as `ref` (`<scope>/<name>@<version>`) in the store of `home`, or of a project folder, with its `.sha256`; returns the archive's path. */
export function storeArchive(bytes: Buffer, home: string, ref: string): string {
  const m = /^([^/]+)\/([^@]+)@(.+)$/.exec(ref);
  assert.ok(m !== null, ref);
  const [, scope, name, version] = m;
  const dir = path.join(home, ".murmur", "artifacts", scope, name, version);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}-${version}.mur.zip`);
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(path.join(dir, `${name}-${version}.sha256`), `${createHash("sha256").update(bytes).digest("hex")}\n`);
  return file;
}

/** The archive `bytes` with its entries changed by `change`. */
export function changedArchive(bytes: Buffer, change: (entries: ZipEntry[]) => ZipEntry[]): Buffer {
  const read = readZip(bytes);
  assert.ok(read.ok);
  return writeZip(change(read.entries.map((e) => ({ ...e }))));
}

/** The archive `bytes` with the text of its entry `entry` changed by `edit`; every other entry, the summary included, is kept. */
export function editedArchive(bytes: Buffer, entry: string, edit: (text: string) => string): Buffer {
  return changedArchive(bytes, (entries) => {
    const e = entries.find((x) => x.name === entry);
    assert.ok(e !== undefined, entry);
    const text = e.bytes.toString("utf8");
    assert.notEqual(edit(text), text, `${entry} is changed`);
    e.bytes = Buffer.from(edit(text), "utf8");
    return entries;
  });
}

/** The packed summary `text` as nexus 0.9.0 to 0.11.0 wrote it: every key but the `question` of each setting. */
export function priorSummary(text: string): string {
  const doc = JSON.parse(text);
  for (const setting of doc.settings) delete setting.question;
  return summaryJson(doc as Json);
}

/**
 * The packed summary `text` as nexus 0.7 and 0.8 wrote it: without `stages`, the
 * `templated_parameters` beside each `templated`, and each script's `purpose`.
 */
export function earlierSummary(text: string): string {
  const doc = JSON.parse(text);
  delete doc.stages;
  for (const setting of doc.settings) delete setting.question;
  const beside = [...doc.rosters.flatMap((r: { variants: object[] }) => r.variants), ...doc.script_capsules, ...doc.scripts];
  for (const entry of beside) delete entry.templated_parameters;
  for (const script of doc.scripts) delete script.purpose;
  return summaryJson(doc as Json);
}

/**
 * The packed summary `text` as nexus 0.12.0 to 0.16.0 wrote it: a merge queue without `purpose` and
 * `concurrency`, and without their entries in `templated` and `templated_parameters`.
 */
export function queueEarlierSummary(text: string): string {
  const doc = JSON.parse(text);
  for (const q of doc.merge_queues ?? []) {
    delete q.purpose;
    delete q.concurrency;
    q.templated = q.templated.filter((t: string) => t !== "/purpose" && t !== "/concurrency");
    delete q.templated_parameters["/purpose"];
    delete q.templated_parameters["/concurrency"];
  }
  return summaryJson(doc as Json);
}

/** `demoPackage` under the name `preset-demo`, which a packed preset's name must start like, with `extra` added to its package.yaml. */
export function packableDemo(version = "0.1.0", extra = "", name = "preset-demo"): PackageFiles {
  const files = demoPackage(version);
  return { ...files, "package.yaml": `${(files["package.yaml"] as string).replace("name: demo\n", `name: ${name}\n`)}${extra}` };
}

/** The bytes `nexus transit preset pack` writes for a package of `files`, made under the folder `scratch`. */
export async function packedPreset(scratch: string, name: string, files: PackageFiles): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(scratch, "pack-"));
  const out = path.join(dir, "dist");
  fs.mkdirSync(out);
  const err = new PassThrough();
  const code = await runTransitCli(["preset", "pack", writePackage(dir, name, files), "--out", out], { cwd: dir, stdout: new PassThrough().resume(), stderr: err, interactive: false });
  assert.equal(code, 0, String(err.read() ?? ""));
  const [archive] = fs.readdirSync(out);
  return fs.readFileSync(path.join(out, archive));
}
