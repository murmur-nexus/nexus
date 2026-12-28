// A package file's text with every `{{ param.<name> }}` replaced by that setting's default in the
// package's package.yaml, as a project that gives no value installs it.

import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

export function fillParamDefaults(text: string, packageDir: string): string {
  if (!fs.existsSync(path.join(packageDir, "package.yaml"))) return text;
  const doc = parse(fs.readFileSync(path.join(packageDir, "package.yaml"), "utf8")) as { parameters?: { name: string; default?: unknown }[] };
  const defaults = new Map((doc.parameters ?? []).map((p) => [p.name, p.default]));
  return text.replace(/\{\{\s*param\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (whole, name: string) => {
    const value = defaults.get(name);
    return value === undefined || typeof value === "object" ? whole : String(value);
  });
}
