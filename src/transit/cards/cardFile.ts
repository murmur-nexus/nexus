import path from "node:path";

import { parse, stringify, TomlDate, TomlError } from "smol-toml";

import type { CardField, FieldType } from "../board/index.js";
import {
  AUTHORED_CARD_FILE_KEYS,
  LEGACY_STAGE_KEY,
  PLACEMENT_CARD_FILE_KEYS,
  REFUSED_CARD_FILE_KEYS,
  RESERVED_FIELD_NAMES,
} from "./cardModel.js";
import { errorMessage, sha256Hex } from "../../util.js";

// Parsing and validating one card file. Pure: the caller reads the bytes, and
// nothing here touches the file system or the board.

/** A board-assigned card id: `crd_` followed by a UUID v7 in simple form. */
export const CARD_ID_PATTERN = /^crd_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;
/** The old card-file scheme's id: a lowercase, hyphenated UUID. Kept on the board as the card's legacy id. */
export const LEGACY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A `[fields]` entry's name. */
export const FIELD_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
/** The largest card file read: 1 MiB. */
export const MAX_CARD_FILE_BYTES = 1024 * 1024;
export const FIELD_TYPES: readonly FieldType[] = ["text", "url", "file", "number", "date", "select"];

/** Parse with integers as bigint, so integer and float stay apart; write with numbers as floats for the same reason. */
export const TOML_PARSE_OPTIONS = { integersAsBigInt: true } as const;
export const TOML_STRINGIFY_OPTIONS = { numbersAsFloat: true } as const;

export type CardFileProblemReason =
  | "unreadable"
  | "too-large"
  | "not-toml-file"
  | "toml-syntax"
  | "missing-id"
  | "bad-id"
  | "id-mismatch"
  | "missing-title"
  | "bad-value"
  | "produced-field"
  | "legacy-key"
  | "reserved-field"
  | "duplicate-id"
  | "unresolved-dependency"
  | "dependency-cycle"
  | "deleted-card"
  | "undeclared-field"
  | "field-type-mismatch"
  | "field-not-an-option";

export interface CardFileProblem {
  path: string;
  reason: CardFileProblemReason;
  /** One line a person can act on; reported as `<path>: <message>`. */
  message: string;
  key?: string;
  line?: number;
  column?: number;
  missingId?: string;
}

export interface CardFileDocument {
  path: string;
  /** Of the file's bytes. */
  sha256: string;
  declaredId: string;
  idKind: "card" | "legacy";
  title: string;
  epic: string | null;
  /** As declared, in file order. */
  dependsOn: string[];
  /** Sorted by name. */
  fields: CardField[];
  /** Null when absent. */
  stage: string | null;
  /** Null when absent. */
  position: number | null;
  /** The canonical text of the unknown keys, or null when there are none. */
  unknownKeysToml: string | null;
}

export type CardFileParseResult = { ok: true; doc: CardFileDocument } | { ok: false; problem: CardFileProblem };

const WHAT_A_FILE_SETS =
  "a card file sets title, epic, depends_on and [fields], and stage and position place a new card";

const KNOWN_KEYS: ReadonlySet<string> = new Set(["id", ...AUTHORED_CARD_FILE_KEYS, ...PLACEMENT_CARD_FILE_KEYS]);

type Table = Record<string, unknown>;

export function isTomlTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function isBlank(value: string): boolean {
  return value.trim() === "";
}

/** True for a `YYYY-MM-DD` string that names a real calendar date. */
function isCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function isDateOnly(value: unknown): value is TomlDate {
  return value instanceof TomlDate && value.isDate();
}

/** A TOML value as a phrase: `the integer 3`, `the string "x"`, `an array`. */
function describe(value: unknown): string {
  if (typeof value === "bigint") return `the integer ${value}`;
  if (typeof value === "number") return `the float ${value}`;
  if (typeof value === "boolean") return `the boolean ${value}`;
  if (typeof value === "string") return `the string ${JSON.stringify(value)}`;
  if (value instanceof TomlDate) {
    if (value.isDate()) return `the date ${value.toISOString()}`;
    return value.isTime() ? "a time of day" : "a date-time";
  }
  if (Array.isArray(value)) return "an array";
  if (isTomlTable(value)) return "a table";
  return "an unsupported value";
}

/** A plain number's stored text: an integer as written, a float with at least one decimal. Null when not a finite number. */
function numberFieldText(value: unknown): string | null {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return Number.isInteger(value) ? value.toFixed(1) : String(value);
  return null;
}

/** A plain field value's type and stored text, or null when the value has no plain form. */
function plainFieldValue(value: unknown): { type: FieldType; value: string } | null {
  if (typeof value === "string") return { type: "text", value };
  const number = numberFieldText(value);
  if (number !== null) return { type: "number", value: number };
  if (isDateOnly(value)) return { type: "date", value: value.toISOString() };
  return null;
}

class Refusal {
  constructor(readonly problem: Omit<CardFileProblem, "path">) {}
}

function refuse(reason: CardFileProblemReason, message: string, extra: Partial<CardFileProblem> = {}): never {
  throw new Refusal({ reason, message, ...extra });
}

function typedFieldValue(name: string, type: FieldType, table: Table): string | null {
  if (!("value" in table)) return null;
  const value = table.value;
  const key = `fields.${name}`;
  const bad = (want: string): never =>
    refuse("bad-value", `field "${name}" has type "${type}", which needs ${want}; got ${describe(value)}`, { key });
  switch (type) {
    case "text":
    case "select":
      if (typeof value !== "string") bad("a string");
      return value as string;
    case "file":
      if (typeof value !== "string" || isBlank(value)) bad("a non-blank string (a path)");
      return value as string;
    case "url": {
      if (typeof value !== "string") bad("an absolute URL string");
      try {
        new URL(value as string);
      } catch {
        bad("an absolute URL string");
      }
      return value as string;
    }
    case "number": {
      const text = numberFieldText(value);
      if (text === null) bad("an integer or a finite float");
      return text;
    }
    case "date":
      if (isDateOnly(value)) return value.toISOString();
      if (typeof value === "string" && isCalendarDate(value)) return value;
      return bad("a date, written 2026-11-01 or \"2026-11-01\"");
  }
}

function readField(name: string, raw: unknown): CardField {
  const key = `fields.${name}`;
  if (!FIELD_NAME_PATTERN.test(name)) {
    refuse("bad-value", `field name "${name}" must be lowercase letters, digits and _, starting with a letter, at most 64 long`, { key });
  }
  if (RESERVED_FIELD_NAMES.has(name)) {
    refuse("reserved-field", `field "${name}" is a universal card field and cannot be a [fields] entry; ${WHAT_A_FILE_SETS}`, { key });
  }
  if (isTomlTable(raw)) {
    const extra = Object.keys(raw).filter((k) => k !== "type" && k !== "value");
    if (extra.length > 0 || !("type" in raw)) {
      refuse(
        "bad-value",
        `field "${name}" written as a table must have exactly "type" and, optionally, "value"` +
          (extra.length > 0 ? `; it also has "${extra[0]}"` : "; it has no \"type\""),
        { key },
      );
    }
    const type = raw.type;
    if (typeof type !== "string" || !FIELD_TYPES.includes(type as FieldType)) {
      refuse("bad-value", `field "${name}" has type ${JSON.stringify(type)}; the types are ${FIELD_TYPES.join(", ")}`, { key });
    }
    return { name, type: type as FieldType, value: typedFieldValue(name, type as FieldType, raw) };
  }
  const plain = plainFieldValue(raw);
  if (!plain) {
    refuse(
      "bad-value",
      `field "${name}" is ${describe(raw)}; a field is a string, a number, a date, or a table { type = "...", value = ... }`,
      { key },
    );
  }
  return { name, ...plain };
}

function sortedTomlValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedTomlValue);
  if (isTomlTable(value)) {
    const out: Table = Object.create(null);
    for (const k of Object.keys(value).sort()) out[k] = sortedTomlValue(value[k]);
    return out;
  }
  return value;
}

/**
 * The canonical text of a set of unknown keys: every table's keys sorted, written
 * with numbers as floats. Null when there are none.
 */
export function canonicalUnknownKeys(keys: Table): string | null {
  if (Object.keys(keys).length === 0) return null;
  return stringify(sortedTomlValue(keys), TOML_STRINGIFY_OPTIONS);
}

/** A smol-toml parse error as one line: `not valid TOML at line L, column C: …`. */
export function tomlSyntaxMessage(err: unknown): { message: string; line?: number; column?: number } {
  const first = (errorMessage(err)).split("\n")[0].replace(/^Invalid TOML document:\s*/, "");
  if (err instanceof TomlError) {
    return { message: `not valid TOML at line ${err.line}, column ${err.column}: ${first}`, line: err.line, column: err.column };
  }
  return { message: `not valid TOML: ${first}` };
}

function parseDocument(filePath: string, text: string, sha256: string): CardFileDocument {
  // 1. The TOML parses.
  let table: Table;
  try {
    table = parse(text, TOML_PARSE_OPTIONS);
  } catch (err) {
    const { message, line, column } = tomlSyntaxMessage(err);
    refuse("toml-syntax", message, line === undefined ? {} : { line, column });
  }

  // 2. Refused keys.
  for (const key of Object.keys(table)) {
    const reason = REFUSED_CARD_FILE_KEYS.get(key);
    if (reason !== undefined) refuse("produced-field", `"${key}" is ${reason}; ${WHAT_A_FILE_SETS}`, { key });
    if (key === LEGACY_STAGE_KEY) {
      refuse("legacy-key", `"${LEGACY_STAGE_KEY}" is the old Transit app's key; a Transit card file names its stage with "stage"`, {
        key,
      });
    }
  }

  // 3. The id.
  if (!("id" in table)) refuse("missing-id", `no "id"; a card file starts with id = "crd_…" (or an old card's UUID)`, { key: "id" });
  const id = table.id;
  let idKind: "card" | "legacy";
  if (typeof id === "string" && CARD_ID_PATTERN.test(id)) idKind = "card";
  else if (typeof id === "string" && LEGACY_ID_PATTERN.test(id)) idKind = "legacy";
  else {
    const hint =
      typeof id === "string" && LEGACY_ID_PATTERN.test(id.toLowerCase())
        ? " (a UUID must be lowercase)"
        : typeof id === "string" && id.startsWith("crd_")
          ? " (a crd_ id is crd_ followed by a UUID v7: 32 lowercase hex digits, the 13th being 7)"
          : "";
    refuse("bad-id", `"id" is ${describe(id)}, which is neither a crd_ id nor a lowercase hyphenated UUID${hint}`, { key: "id" });
  }
  const declaredId = id;

  // 4. The file name matches the id.
  const expected = `${declaredId}.toml`;
  if (path.basename(filePath) !== expected) {
    refuse("id-mismatch", `the file declares id "${declaredId}", so it must be named "${expected}", not "${path.basename(filePath)}"`, {
      key: "id",
    });
  }

  // 5. The title.
  if (!("title" in table)) refuse("missing-title", `no "title"; every card file needs a title`, { key: "title" });
  const title = table.title;
  if (typeof title !== "string") refuse("bad-value", `"title" is ${describe(title)}; it must be a string`, { key: "title" });
  if (isBlank(title)) refuse("missing-title", `"title" is blank; every card file needs a title`, { key: "title" });

  // 6. Every other value.
  let epic: string | null = null;
  if ("epic" in table) {
    if (typeof table.epic !== "string" || isBlank(table.epic)) {
      refuse("bad-value", `"epic" is ${describe(table.epic)}; it must be a non-blank string (leave it out for none)`, { key: "epic" });
    }
    epic = table.epic;
  }

  const dependsOn: string[] = [];
  if ("depends_on" in table) {
    const deps = table.depends_on;
    if (!Array.isArray(deps)) refuse("bad-value", `"depends_on" is ${describe(deps)}; it must be an array of card ids`, { key: "depends_on" });
    for (const dep of deps as unknown[]) {
      if (typeof dep !== "string" || !(CARD_ID_PATTERN.test(dep) || LEGACY_ID_PATTERN.test(dep))) {
        refuse("bad-value", `"depends_on" holds ${describe(dep)}, which is neither a crd_ id nor a lowercase hyphenated UUID`, {
          key: "depends_on",
        });
      }
      if (dep === declaredId) refuse("bad-value", `"depends_on" names the card's own id ${dep}`, { key: "depends_on" });
      if (dependsOn.includes(dep)) refuse("bad-value", `"depends_on" names ${dep} twice`, { key: "depends_on" });
      dependsOn.push(dep);
    }
  }

  const fields: CardField[] = [];
  if ("fields" in table) {
    const raw = table.fields;
    if (!isTomlTable(raw)) refuse("bad-value", `"fields" is ${describe(raw)}; it must be a table, [fields]`, { key: "fields" });
    for (const name of Object.keys(raw).sort()) fields.push(readField(name, (raw)[name]));
  }

  let stage: string | null = null;
  if ("stage" in table) {
    if (typeof table.stage !== "string" || isBlank(table.stage)) {
      refuse("bad-value", `"stage" is ${describe(table.stage)}; it must be a non-blank string`, { key: "stage" });
    }
    stage = table.stage;
  }

  let position: number | null = null;
  if ("position" in table) {
    const raw = table.position;
    if (typeof raw !== "bigint" || raw < BigInt(Number.MIN_SAFE_INTEGER) || raw > BigInt(Number.MAX_SAFE_INTEGER)) {
      refuse("bad-value", `"position" is ${describe(raw)}; it must be an integer within ±${Number.MAX_SAFE_INTEGER}`, {
        key: "position",
      });
    }
    position = Number(raw);
  }

  const unknown: Table = Object.create(null);
  for (const key of Object.keys(table)) if (!KNOWN_KEYS.has(key)) unknown[key] = table[key];

  return {
    path: filePath,
    sha256,
    declaredId,
    idKind,
    title: title,
    epic,
    dependsOn,
    fields,
    stage,
    position,
    unknownKeysToml: canonicalUnknownKeys(unknown),
  };
}

/**
 * Parses and validates one card file. The first problem found is returned, in
 * this order: TOML syntax, refused keys, the id, the file name, the title, every
 * other value. `opts.sha256` is the hash of the file's bytes when the caller has
 * them; otherwise the UTF-8 encoding of `text` is hashed.
 */
export function parseCardFile(filePath: string, text: string, opts: { sha256?: string } = {}): CardFileParseResult {
  try {
    return { ok: true, doc: parseDocument(filePath, text, opts.sha256 ?? sha256Hex(text)) };
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, problem: { path: filePath, ...err.problem } };
    throw err;
  }
}

/** `<path>: <message>`, the line a refusal is reported as. */
export function formatCardFileProblem(problem: CardFileProblem): string {
  return `${problem.path}: ${problem.message}`;
}
