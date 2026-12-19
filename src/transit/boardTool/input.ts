import { CARD_ID_PATTERN, LEGACY_ID_PATTERN } from "../cards/index.js";
import type { BoardToolField, BoardToolFieldType, BoardToolInput, BoardToolVerb } from "./verbs.js";

// The model's input to one verb, checked against the verb's fields before any
// command line is built. Values reach the command as `--name=value` or after
// `--`, so this is about shape: a card that is a card, text that is one bounded
// value, and nothing the verb does not list.

const MAX_TEXT = 4000;
const MAX_REASON = 1000;

type InputCheck =
  | { ok: true; input: BoardToolInput; reason: string | null }
  | { ok: false; code: "bad-input" | "no-reason"; message: string };

const PREFIX = "nexus transit tool:";

/**
 * The field types whose value may also arrive as JSON text of that shape: a
 * model often sends a list or an object as a string. The text is decoded once
 * and the decoded value checked as if it had been sent; nothing else is decoded.
 */
export const JSON_TEXT_FIELD_TYPES: ReadonlySet<BoardToolFieldType> = new Set<BoardToolFieldType>(["cards", "fields", "names"]);

/** What a JSON-text field must decode to, worded as `fieldProblem`'s "must be …". */
const JSON_TEXT_SHAPE: Partial<Record<BoardToolFieldType, string>> = {
  cards: "a list of cards",
  fields: "an object of field name to text or number",
  names: "a non-empty list of names",
};

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function textProblem(value: unknown): string | null {
  if (typeof value !== "string") return `must be text, got ${show(value)}`;
  if (value.trim() === "") return "is blank";
  if (value.length > MAX_TEXT) return `is ${value.length} characters; at most ${MAX_TEXT}`;
  if (value.includes("\0")) return "holds a NUL character";
  return null;
}

function cardProblem(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? null : `must be a card number (1 or more), got ${show(value)}`;
  }
  if (typeof value !== "string") return `must be a card number or a crd_ id, got ${show(value)}`;
  if (value.startsWith("-") || !(CARD_ID_PATTERN.test(value) || LEGACY_ID_PATTERN.test(value) || /^\d+$/.test(value))) {
    return `${show(value)} is not a crd_ id, a card number or a legacy id`;
  }
  return null;
}

function fieldProblem(field: BoardToolField, value: unknown): string | null {
  switch (field.type) {
    case "card":
      return cardProblem(value);
    case "string":
      return textProblem(value);
    case "bool":
      return typeof value === "boolean" ? null : `must be true or false, got ${show(value)}`;
    case "int":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? null : `must be an integer, 1 or more, got ${show(value)}`;
    case "address": {
      const problem = textProblem(value);
      if (problem !== null) return problem;
      const text = value as string;
      const parts = text.split(".");
      if (text.startsWith("-") || parts.length > 2 || parts.some((p) => p.trim() === "")) {
        return `must be <stage> or <stage>.<track>, got ${show(text)}`;
      }
      return null;
    }
    case "cards": {
      if (!Array.isArray(value)) return `must be a list of cards, got ${show(value)}`;
      for (const c of value) {
        const problem = cardProblem(c);
        if (problem !== null) return `holds a card that is not one: ${problem}`;
      }
      return null;
    }
    case "names": {
      if (!Array.isArray(value) || value.length === 0) return `must be a non-empty list of names, got ${show(value)}`;
      for (const n of value) {
        const problem = textProblem(n);
        if (problem !== null) return `holds a name that ${problem}`;
      }
      return null;
    }
    case "fields": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return `must be an object of field name to text or number, got ${show(value)}`;
      }
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) return "names no field";
      for (const [name, v] of entries) {
        const nameProblem = textProblem(name);
        if (nameProblem !== null || name.includes("=")) return `has a field name ${show(name)} that ${nameProblem ?? "holds ="}`;
        if (typeof v === "number") {
          if (!Number.isFinite(v)) return `field ${show(name)} must be text or a finite number, got ${show(v)}`;
        } else {
          const problem = textProblem(v);
          if (problem !== null) return `field ${show(name)} ${problem}`;
        }
      }
      return null;
    }
    case "op":
      return value === "add" || value === "rm" ? null : `must be "add" or "rm", got ${show(value)}`;
  }
}

/** The fields a verb takes, as `help` and refusals list them: `card!, to!`, or `none`. */
function fieldList(verb: BoardToolVerb): string {
  return verb.fields.length === 0 ? "none" : verb.fields.map((fl) => `${fl.name}${fl.required ? "!" : ""}`).join(", ");
}

/**
 * Checks `input` (the whole input object, `verb` included) against `verb`'s
 * fields. `verb` and `reason` are always allowed; on a verb that writes, a
 * missing or blank reason is `no-reason`, and the reason is trimmed with its
 * line breaks made spaces. A read verb ignores `reason`.
 */
export function checkInput(verb: BoardToolVerb, input: Readonly<Record<string, unknown>>): InputCheck {
  const bad = (message: string): InputCheck => ({ ok: false, code: "bad-input", message: `${PREFIX} ${verb.verb}: ${message}` });
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "verb" || key === "reason") continue;
    const field = verb.fields.find((fl) => fl.name === key);
    if (field === undefined) return bad(`takes no field ${show(key)}; its fields are ${fieldList(verb)} (and reason)`);
    if (value === undefined || value === null) continue;
    if (JSON_TEXT_FIELD_TYPES.has(field.type) && typeof value === "string") {
      let decoded: unknown;
      try {
        decoded = JSON.parse(value);
      } catch {
        // The engine's SyntaxError wording varies by Node version and can quote raw line breaks.
        return bad(`${key} is text that is not JSON; it must be ${JSON_TEXT_SHAPE[field.type]}, or that as JSON text, got ${show(value)}`);
      }
      const problem = fieldProblem(field, decoded);
      if (problem !== null) return bad(`${key} (given as JSON text) ${problem}`);
      out[key] = decoded;
      continue;
    }
    const problem = fieldProblem(field, value);
    if (problem !== null) return bad(`${key} ${problem}`);
    out[key] = value;
  }
  for (const field of verb.fields) {
    if (field.required && out[field.name] === undefined) return bad(`needs ${field.name}; its fields are ${fieldList(verb)}`);
  }

  if (!verb.writes) return { ok: true, input: out, reason: null };
  const raw = input.reason;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return { ok: false, code: "no-reason", message: `${PREFIX} ${verb.verb} changes the board and needs a reason: say why in "reason"` };
  }
  if (typeof raw !== "string") return bad(`reason must be text, got ${show(raw)}`);
  if (raw.includes("\0")) return bad("reason holds a NUL character");
  const reason = raw.trim().replace(/\r\n|[\r\n\u2028\u2029]/g, " ");
  if (reason.length > MAX_REASON) return bad(`reason is ${reason.length} characters; at most ${MAX_REASON}`);
  return { ok: true, input: out, reason };
}
