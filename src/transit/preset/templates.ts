// Briefing templates (spec §7B.3): a file per roster stage, with `{{ name }}` placeholders.
// There is no template registry and no default template.

import { readFileSync, statSync } from "node:fs";
import { errorMessage } from "../../util.js";

interface Placeholder {
  name: string;
  /** 1-based line in the template. */
  line: number;
}

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Every `{{ name }}` in `text`, in order, with its line. */
export function findPlaceholders(text: string): Placeholder[] {
  const found: Placeholder[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i].matchAll(PLACEHOLDER)) found.push({ name: match[1], line: i + 1 });
  }
  return found;
}

export type TemplateRead = { ok: true; text: string } | { ok: false; reason: "missing" } | { ok: false; reason: "unreadable"; detail: string };

/** The template file's text, or why there is none. A directory counts as missing. */
export function readTemplate(file: string): TemplateRead {
  try {
    if (!statSync(file).isFile()) return { ok: false, reason: "missing" };
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "missing" };
    return { ok: false, reason: "unreadable", detail: errorMessage(error) };
  }
}
