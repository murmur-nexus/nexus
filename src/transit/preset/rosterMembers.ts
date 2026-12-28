// The one reader of a mur roster.yaml. A member is a published capsule
// (`capsule` + `version`) or a private one (`source:`, a folder holding murmur.yaml and
// murmur.lock, relative to the folder holding roster.yaml). Exactly one member is
// `entry: true`: the lead, which takes the card's work folder and conversation, and whose
// report decides the run. A member may set `model`, `effort`, `thinking` and `reads_lead`;
// a key written with no value is absent. In a package, a value may be one `{{ param.<name> }}`, filled at install and
// judged then. Every other module reads a roster through here.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { errorMessage } from "../../util.js";
import type { SettingFrom } from "../run/runModel.js";
import { manifestInferenceSettings } from "./manifest.js";
import { parsePresetText } from "./parse.js";
import { isEffortWord, isModelId, THINKING_SETTINGS, type ThinkingSetting } from "./types.js";

export type RosterMemberForm =
  | { form: "source"; source: string; folder: string; manifest: string }
  | { form: "installed"; capsule: string; version: string };

export type RosterMember = RosterMemberForm & {
  name: string;
  entry: boolean;
  readsLead: boolean;
  /** What roster.yaml sets for the member, each in place of its manifest's `inference:` value. */
  overrides: { model: string | null; effort: string | null; thinking: ThinkingSetting | null };
};

export interface RosterRead {
  /** The roster.yaml, absolute. */
  file: string;
  /** The folder holding it. */
  dir: string;
  /** In roster order. */
  members: RosterMember[];
  /** The member marked `entry: true`. */
  entry: RosterMember;
}

/** A roster.yaml nexus cannot run: the message names the file, the member when there is one, and what is wrong. */
export class RosterReadError extends Error {
  readonly file: string;
  readonly member: string | null;

  constructor(file: string, member: string | null, why: string) {
    super(member === null ? `${file}: ${why}` : `${file}: member ${member}: ${why}`);
    this.name = "RosterReadError";
    this.file = file;
    this.member = member;
  }
}

const CHANNELS = ["latest", "stable", "edge"];
const MEMBER_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** A whole value that is one `{{ param.<name> }}`: a package's roster before install fills it. */
const isPlaceholder = (v: unknown): boolean => typeof v === "string" && /^\{\{\s*param\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}$/.test(v.trim());

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const show = (v: unknown): string => (v === undefined ? "nothing" : typeof v === "string" ? JSON.stringify(v) : v === null ? "null" : Array.isArray(v) ? "a list" : typeof v === "object" ? "a mapping" : String(v));

/** The roster in `text`, read as the file `rosterFile` (absolute). Pure: it does not touch the disk. */
export function readRosterText(text: string, rosterFile: string): RosterRead {
  const fail = (why: string, member: string | null = null): never => {
    throw new RosterReadError(rosterFile, member, why);
  };
  const parsed = parsePresetText(text);
  if (parsed.value === undefined) {
    const problem = parsed.problems[0];
    const message = (problem?.message ?? "it cannot be read").replace(/; a preset is .*$/, "");
    if (/is empty|not a mapping/.test(message)) fail(`${message.replace(/^the file/, "it")}; a roster.yaml is a mapping with a members list`);
    fail(`it is not YAML: ${message}${problem?.line === undefined ? "" : ` (line ${problem.line})`}`);
  }
  const doc = parsed.value!;
  if (!Array.isArray(doc.members)) fail("it declares no members list");
  const raw = doc.members as unknown[];
  if (raw.length === 0) fail("its members list is empty");
  const dir = path.dirname(rosterFile);
  const members: RosterMember[] = [];
  const names = new Set<string>();
  raw.forEach((m, i) => {
    if (!isObj(m)) fail(`members[${i}] is not a mapping`);
    const item = m as Record<string, unknown>;
    const value = (key: string): unknown => (item[key] === null ? undefined : item[key]);
    const name = value("name");
    if (typeof name !== "string" || name.trim() === "") fail(`members[${i}] has no name`);
    const who = name as string;
    if (!MEMBER_NAME.test(who)) fail(`the name is not a lowercase letter followed by up to 31 lowercase letters, digits and -`, who);
    if (names.has(who)) fail("two members have this name", who);
    names.add(who);

    const hasSource = value("source") !== undefined;
    const hasInstalled = value("capsule") !== undefined || value("version") !== undefined;
    if (hasSource && hasInstalled) fail("it sets both source and capsule/version; a member is one or the other", who);
    if (!hasSource && !hasInstalled) fail("it sets neither source nor capsule and version", who);
    let form: RosterMemberForm;
    if (hasSource) {
      const source = value("source");
      if (typeof source !== "string" || source.trim() === "") fail(`source must be a folder relative to the roster; got ${show(source)}`, who);
      const rel = (source as string).trim();
      if (path.isAbsolute(rel)) fail(`source ${JSON.stringify(rel)} is absolute; write it relative to the folder holding roster.yaml`, who);
      const folder = path.resolve(dir, rel);
      form = { form: "source", source: rel, folder, manifest: path.join(folder, "murmur.yaml") };
    } else {
      const capsule = value("capsule");
      if (typeof capsule !== "string" || capsule.trim() === "") fail(`an installed member needs capsule: <scope>/<name>; got ${show(capsule)}`, who);
      const v = value("version");
      let version: string | null = null;
      if (typeof v === "string") version = v.trim();
      else if (typeof v === "number") {
        const written = parsed.sourceOf(["members", i, "version"]);
        if (written === undefined) fail(`version ${v} is a number; quote it`, who);
        version = written!;
      } else fail(`an installed member needs version: <exact version>; got ${show(v)}`, who);
      if (version === "") fail("version is blank; pin the exact version", who);
      if (CHANNELS.includes(version!)) fail(`version ${JSON.stringify(version)} is a channel, not a version; pin the exact version`, who);
      form = { form: "installed", capsule: (capsule as string).trim(), version: version! };
    }

    const entry = value("entry");
    if (entry !== undefined && typeof entry !== "boolean") fail(`entry must be true or false; got ${show(entry)}`, who);
    const readsLead = value("reads_lead");
    if (readsLead !== undefined && typeof readsLead !== "boolean") fail(`reads_lead must be true or false; got ${show(readsLead)}`, who);
    const model = value("model");
    if (model !== undefined && !isPlaceholder(model) && (typeof model !== "string" || !isModelId(model.trim()))) {
      fail(`model ${show(model)} is not a model id: use letters, digits and . _ - : / @ + [ ], start with a letter or digit, and keep it to 200 characters`, who);
    }
    const effort = value("effort");
    if (effort !== undefined && !isPlaceholder(effort) && (typeof effort !== "string" || !isEffortWord(effort.trim()))) {
      fail(`effort ${show(effort)} is not one word: use letters, digits, - and _, start with a letter or digit, and keep it to 64 characters`, who);
    }
    const thinking = value("thinking");
    if (thinking !== undefined && !isPlaceholder(thinking) && (typeof thinking !== "string" || !(THINKING_SETTINGS as readonly string[]).includes(thinking.trim()))) {
      fail(`thinking must be enabled or disabled; got ${show(thinking)}`, who);
    }
    members.push({
      ...form,
      name: who,
      entry: entry === true,
      readsLead: readsLead === true,
      overrides: {
        model: typeof model === "string" ? model.trim() : null,
        effort: typeof effort === "string" ? effort.trim() : null,
        thinking: typeof thinking === "string" ? (thinking.trim() as ThinkingSetting) : null,
      },
    });
  });
  const entries = members.filter((m) => m.entry);
  if (entries.length === 0) fail("no member is marked entry: true; mark the lead, whose report decides the run");
  if (entries.length > 1) fail(`members ${entries.map((m) => m.name).join(", ")} are each marked entry: true; mark one`);
  return { file: rosterFile, dir, members, entry: entries[0] };
}

/** The roster in `rosterFile` (absolute). Throws RosterReadError. */
export function readRoster(rosterFile: string): RosterRead {
  let text: string;
  try {
    text = readFileSync(rosterFile, "utf8");
  } catch (err) {
    throw new RosterReadError(rosterFile, null, `it cannot be read: ${errorMessage(err)}`);
  }
  return readRosterText(text, rosterFile);
}

/** What one member runs with, as `capsule-starting` and `formation-start` record it. A value and its source are null together. */
export interface MemberSettings {
  name: string;
  entry: boolean;
  model: string | null;
  modelFrom: SettingFrom | null;
  effort: string | null;
  effortFrom: SettingFrom | null;
  thinking: string | null;
  thinkingFrom: SettingFrom | null;
}

/**
 * The member's model, effort and thinking, by mur's member rule, key by key: roster.yaml's
 * value (`roster`) when the member sets that key, else a `source:` member's manifest
 * `inference:` value (`manifest`), else null. Each key in roster.yaml replaces only that key
 * of the manifest, so a member that sets only `model` still runs its manifest's `effort` and
 * `thinking`. An installed member's manifest is inside its artifact, so what roster.yaml
 * leaves unset stays null; so does it for an unreadable manifest. Never throws.
 */
export function memberSettings(member: RosterMember, readManifest: (file: string) => string = (f) => readFileSync(f, "utf8")): MemberSettings {
  let manifest = { model: null as string | null, effort: null as string | null, thinking: null as string | null };
  if (member.form === "source") {
    try {
      manifest = manifestInferenceSettings(readManifest(member.manifest));
    } catch {
      // Unreadable: mur refuses it at launch; nothing is known here.
    }
  }
  const pick = (roster: string | null, own: string | null): [string | null, SettingFrom | null] =>
    roster !== null ? [roster, "roster"] : own !== null ? [own, "manifest"] : [null, null];
  const [model, modelFrom] = pick(member.overrides.model, manifest.model);
  const [effort, effortFrom] = pick(member.overrides.effort, manifest.effort);
  const [thinking, thinkingFrom] = pick(member.overrides.thinking, manifest.thinking);
  return { name: member.name, entry: member.entry, model, modelFrom, effort, effortFrom, thinking, thinkingFrom };
}

/** Folder names a member folder's files are not taken from, at any depth: mur's own state, a work folder, git. */
const SKIPPED = new Set([".murmur", "workdir", ".git"]);

/** Every regular file under each distinct `source:` folder, absolute and sorted. Symlinks and unreadable folders are skipped. */
export function rosterSourceFiles(read: RosterRead): string[] {
  const out = new Set<string>();
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!SKIPPED.has(name)) walk(full);
      } else if (st.isFile()) out.add(full);
    }
  };
  for (const folder of new Set(read.members.flatMap((m) => (m.form === "source" ? [m.folder] : [])))) walk(folder);
  return [...out].sort();
}

/**
 * Each member of `text` as written, a mapping per member in roster order; [] when the text is
 * not YAML or has no members list. For a reader that needs a member's values before they are
 * judged, such as `preset needs` finding the parameters a member's `source:` is chosen by.
 */
export function rosterWrittenMembers(text: string): Record<string, unknown>[] {
  const parsed = parsePresetText(text);
  const members = parsed.value?.members;
  return Array.isArray(members) ? members.map((m) => (isObj(m) ? m : {})) : [];
}
