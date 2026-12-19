import type { FieldType } from "../board/index.js";
import type { CardFileDocument, CardFileProblem } from "./cardFile.js";

// A card file's [fields] checked against the field declarations of a preset.
// Pure, and the card layer's own shape: the caller maps the preset's
// card_fields onto DeclaredCardField. Only the fields a file has are checked:
// a declared field the file leaves out, and a field without a value, pass.

export interface DeclaredCardField {
  name: string;
  type: FieldType;
  /** The allowed values of a `select` field, in declared order; null for every other type. */
  options: readonly string[] | null;
}

/**
 * The first problem with `doc`'s fields, in field-name order, or null. Within
 * one field: not declared, then a type other than the declared one, then a
 * `select` value that is not one of the declared options.
 */
export function checkCardFields(doc: CardFileDocument, declared: readonly DeclaredCardField[]): CardFileProblem | null {
  const byName = new Map(declared.map((decl) => [decl.name, decl]));
  for (const field of doc.fields) {
    const key = `fields.${field.name}`;
    const name = JSON.stringify(field.name);
    const decl = byName.get(field.name);
    if (decl === undefined) {
      const names = declared.length === 0 ? "the preset declares none" : `declared: ${declared.map((d) => d.name).join(", ")}`;
      return {
        path: doc.path,
        reason: "undeclared-field",
        key,
        message: `field ${name} is not declared in the preset's card_fields (${names}); declare it there, or remove it from the file`,
      };
    }
    if (field.type !== decl.type) {
      return {
        path: doc.path,
        reason: "field-type-mismatch",
        key,
        message:
          `field ${name} is declared as type ${JSON.stringify(decl.type)} in the preset's card_fields, ` +
          `but the file gives it type ${JSON.stringify(field.type)}; write ${field.name} = { type = ${JSON.stringify(decl.type)}, value = … }`,
      };
    }
    if (decl.type === "select" && field.value !== null && !(decl.options ?? []).includes(field.value)) {
      return {
        path: doc.path,
        reason: "field-not-an-option",
        key,
        message: `field ${name} is ${JSON.stringify(field.value)}, which is not one of its options in the preset's card_fields: ${(decl.options ?? []).join(", ")}`,
      };
    }
  }
  return null;
}
