import { parse, stringify, TomlDate } from "smol-toml";

import type { CardField } from "../board/index.js";
import { TOML_PARSE_OPTIONS, TOML_STRINGIFY_OPTIONS } from "./cardFile.js";
import type { CardModel } from "./cardModel.js";

// Writes a card as a card file: the authored part, and the placement it has on
// the board. Nothing produced is ever written, so re-importing the file changes
// nothing.

const HEADER = (number: number) =>
  `# Transit card ${number}, written by \`nexus transit add\` or \`edit\`.\n` +
  "# Board state (number, status, deliverables, reports, notes) lives on the board and is never read from this file.\n";

const INTEGER_TEXT = /^[+-]?\d+$/;

/** A stored `number` value as TOML: an integer when it reads as one, otherwise a float. */
function numberValue(text: string): bigint | number {
  return INTEGER_TEXT.test(text) ? BigInt(text) : Number(text);
}

/** One TOML value as it appears after `key = `. */
function tomlValue(value: unknown): string {
  return stringify({ v: value }, TOML_STRINGIFY_OPTIONS).trim().slice("v = ".length);
}

/**
 * A field as one `name = value` line: plain when its type is the one the plain
 * form infers (text, number, date) and it has a value, otherwise an inline
 * `{ type = "...", value = ... }`.
 */
function fieldLine(field: CardField): string {
  const plain = (value: unknown) => `${field.name} = ${tomlValue(value)}`;
  if (field.value === null) return `${field.name} = { type = ${tomlValue(field.type)} }`;
  switch (field.type) {
    case "text":
      return plain(field.value);
    case "number":
      return plain(numberValue(field.value));
    case "date":
      return plain(new TomlDate(field.value));
    default:
      return `${field.name} = { type = ${tomlValue(field.type)}, value = ${tomlValue(field.value)} }`;
  }
}

export function serializeCardFile(model: CardModel): string {
  const { authored, placement, produced } = model;
  const doc: Record<string, unknown> = Object.create(null);
  doc.id = authored.cardId;
  doc.title = authored.title;
  doc.stage = placement.stage;
  doc.position = BigInt(placement.position);
  if (authored.epic !== null) doc.epic = authored.epic;
  if (authored.dependsOn.length > 0) doc.depends_on = [...authored.dependsOn].sort();
  if (authored.unknownKeysToml !== null) {
    const unknown = parse(authored.unknownKeysToml, TOML_PARSE_OPTIONS) as Record<string, unknown>;
    for (const key of Object.keys(unknown)) doc[key] = unknown[key];
  }
  let text = HEADER(produced.number) + stringify(doc, TOML_STRINGIFY_OPTIONS);
  if (authored.fields.length > 0) {
    const fields = [...authored.fields].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    text += `\n[fields]\n${fields.map(fieldLine).join("\n")}\n`;
  }
  return text;
}
