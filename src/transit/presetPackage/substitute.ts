// `{{ param.<name> }}` and `{{ credential.<name> }}` substitution, in memory. In a YAML file a placeholder in a plain or
// quoted scalar value is replaced by rewriting that one scalar with the YAML library, so
// any character is safe and the rest of the file stays byte for byte; a scalar that is
// exactly one boolean placeholder becomes a YAML boolean, and one that is exactly one
// integer placeholder a plain YAML integer (no tag, no quotes). A scalar that is exactly one
// list placeholder and a direct item of a flow list becomes the list's items; one that is exactly an
// `omitWhole` placeholder (`auto: cpu`) takes its block-mapping key's whole line out. Everywhere else (other text
// files, YAML comments and block scalars) the value is spliced as text, and a value that
// holds a quote, backslash, dollar, backtick, NUL or line break is refused there, never
// escaped. A credential placeholder becomes the bare name of the variable the board reads
// (always `CREDENTIAL_VARIABLE`, so the text rule never refuses it, and always text, never
// a YAML boolean); `api_key: ${{{ credential.github }}}` renders `${GITHUB_TOKEN}`. Every
// other `{{ … }}` is left alone, and so is a parameter `renderFile` is told to leave: the
// install leaves each machine parameter's placeholder in the preset file, and reading the
// preset fills it in (`fillNamedParameters`).

import { isCollection, isMap, isPair, isScalar, isSeq, LineCounter, parseAllDocuments, stringify, visit, type Scalar, type YAMLSeq } from "yaml";

import type { ParameterValue } from "./values.js";
import { valueText } from "./values.js";

/** Either placeholder: group 1 is the namespace, group 2 the name as written. */
const ANY_PLACEHOLDER = /\{\{\s*(param|credential)\.([^{}]*?)\s*\}\}/g;

type Namespace = "param" | "credential";

/** yaml's message without its " at line N, column M:" tail and source excerpt; the line is given separately. */
function yamlMessage(message: string): string {
  return message.split("\n")[0].replace(/ at line \d+, column \d+:?$/, "").replace(/:$/, "");
}

/** Characters a value spliced as text may not hold. */
const TEXT_REFUSED = /[\r\n\0'"`$\\]/;

export interface PackageFileBytes {
  /** Relative to the package folder, `/` separators. */
  rel: string;
  bytes: Buffer;
}

/** A value, typed, with its declared parameter type. */
export interface SubstitutionValue {
  value: ParameterValue;
  type: "text" | "path" | "boolean" | "select" | "integer" | "list";
  /**
   * In a YAML file, a scalar that is exactly this placeholder leaves its key out: the
   * key's whole line goes (an `auto: cpu` value, which declares no limit). It may stand so
   * only as the whole value of a key in a block mapping, on that key's own line; anywhere
   * else alone in a scalar it is a package error. Elsewhere the value is spliced as usual.
   */
  omitWhole?: boolean;
}

export interface RenderResult {
  bytes: Buffer;
  /** Package errors: an unknown parameter, a placeholder in a key, a YAML file that does not parse. */
  packageErrors: string[];
  /** Text-rule refusals: `parameter <name>: its value holds …`. */
  refusals: string[];
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/** The text of `bytes`, or null when they hold a NUL byte or are not valid UTF-8 (copied byte for byte). */
export function textOf(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function isYamlFile(rel: string): boolean {
  return /\.ya?ml$/i.test(rel);
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

interface Occurrence {
  start: number;
  end: number;
  ns: Namespace;
  name: string;
  line: number;
}

/** Every `{{ param.<name> }}` and `{{ credential.<name> }}` in `text`, in order, each with its namespace. */
function occurrences(text: string): Occurrence[] {
  const starts = lineStarts(text);
  const out: Occurrence[] = [];
  for (const m of text.matchAll(ANY_PLACEHOLDER)) {
    out.push({ start: m.index, end: m.index + m[0].length, ns: m[1] as Namespace, name: m[2], line: lineAt(starts, m.index) });
  }
  return out;
}

function written(o: { ns: Namespace; name: string }): string {
  return `{{ ${o.ns}.${o.name} }}`;
}

function noun(ns: Namespace): string {
  return ns === "param" ? "parameter" : "credential";
}

/** What each placeholder is replaced by: a parameter's value as text, a credential's variable name. */
interface Fill {
  values: ReadonlyMap<string, SubstitutionValue>;
  credentials: ReadonlyMap<string, string>;
  /** Whether a placeholder stays exactly as written: it is neither filled nor unknown. */
  left: (ns: Namespace, name: string) => boolean;
}

/** `text` with every placeholder `fill` does not leave replaced by `fillText`. */
function fillAll(fill: Fill, text: string): string {
  return text.replace(ANY_PLACEHOLDER, (m, ns: Namespace, name: string) => (fill.left(ns, name) ? m : fillText(fill, ns, name)));
}

function fillText(fill: Fill, ns: Namespace, name: string): string {
  return ns === "param" ? valueText(fill.values.get(name)!.value) : fill.credentials.get(name)!;
}

function refusedChar(v: string): string | null {
  const m = TEXT_REFUSED.exec(v);
  if (m === null) return null;
  const c = m[0];
  if (c === "\n" || c === "\r") return "a line break";
  if (c === "\0") return "a NUL";
  return c;
}

function textRefusal(name: string, held: string, rel: string, line: number, where: string): string {
  return (
    `parameter ${name}: its value holds ${held} and lands in ${rel} line ${line} ${where}; ` +
    "a value written into a script or text file may not hold a quote, backslash, dollar, backtick or line break"
  );
}

function unknownMessage(rel: string, o: Occurrence): string {
  return `${rel} line ${o.line}: ${written(o)} names no ${noun(o.ns)} the package declares`;
}

/** Whether every placeholder in `rel` names a declared parameter or credential; one package error per unknown one. */
function unknownPlaceholders(occ: Occurrence[], rel: string, known: { has(ns: Namespace, name: string): boolean }): string[] {
  return occ.filter((o) => !known.has(o.ns, o.name)).map((o) => unknownMessage(rel, o));
}

/** A YAML scalar in the source: its value range, style, and whether it is a mapping key. */
interface ScalarSpan {
  start: number;
  end: number;
  node: Scalar;
  isKey: boolean;
  inFlow: boolean;
  /** The list it is a direct item of. */
  seq: YAMLSeq | null;
  /** For the value of a key in a block mapping: the key's start offset; else null. */
  blockKeyStart: number | null;
}

interface Edit {
  start: number;
  end: number;
  text: string;
  /** The edit takes out a whole line. */
  removesLine?: boolean;
}

/**
 * The whole line of the block-mapping key whose value is `span`, from its start through its
 * line break: when that line holds only indentation, the key, `:`, the value and an optional
 * comment. Null for any other place.
 */
function wholeKeyLine(text: string, starts: number[], span: ScalarSpan): { start: number; end: number } | null {
  if (span.blockKeyStart === null || span.node.anchor !== undefined || span.node.tag !== undefined) return null;
  const lineNo = lineAt(starts, span.blockKeyStart);
  if (lineAt(starts, span.start) !== lineNo || lineAt(starts, span.end) !== lineNo) return null;
  const start = starts[lineNo - 1];
  const next = lineNo < starts.length ? starts[lineNo] : text.length;
  const lineText = text.slice(start, next).replace(/\r?\n$/, "");
  if (!/^[ \t]*$/.test(text.slice(start, span.blockKeyStart))) return null;
  const keyAndColon = text.slice(span.blockKeyStart, span.start);
  if (!/^(?:[A-Za-z0-9_.-]+|"[^"\n]*"|'[^'\n]*')[ \t]*:[ \t]+$/.test(keyAndColon)) return null;
  const after = lineText.slice(span.end - start);
  if (!/^[ \t]*(?:#.*)?$/.test(after)) return null;
  return { start, end: next };
}

/** The new source of a scalar whose value is `v`: the YAML library's own rendering, kept to one line. */
function yamlScalar(v: string, style: Scalar["type"], inFlow: boolean): string {
  const preferred = style === "QUOTE_DOUBLE" || style === "QUOTE_SINGLE" ? style : "PLAIN";
  let out = stringify(v, { lineWidth: 0, minContentWidth: 0, defaultStringType: preferred, defaultKeyType: "PLAIN" }).replace(/\n$/, "");
  const plain = !out.startsWith('"') && !out.startsWith("'");
  if (out.includes("\n") || /^[|>]/.test(out) || (plain && inFlow && /[,[\]{}]/.test(out))) {
    out = stringify(v, { lineWidth: 0, minContentWidth: 0, defaultStringType: "QUOTE_DOUBLE" }).replace(/\n$/, "");
  }
  return out;
}

/** The type and place of each piece of source yaml keeps with a flow list: commas, spaces, comments, line breaks. */
type Piece = { type: string; offset: number; source: string };

/**
 * The edits that take the item `span` out of the flow list `seq`, with the comma before it,
 * or for the first item the comma after it. Space around the comma goes too, but a comment
 * between the comma and the item stays. `seq` was parsed with `keepSourceTokens`.
 */
function removeItem(seq: YAMLSeq, span: ScalarSpan): Edit[] {
  const token = seq.srcToken;
  const items = token?.type === "flow-collection" ? token.items : [];
  // A scalar that is an item by itself stands in `value`; yaml moves it there from `key`.
  const at = items.findIndex((i) => i.value?.offset === span.start);
  const isComma = (p: Piece) => p.type === "comma";
  const end = (p: Piece) => p.offset + p.source.length;
  const blank = (pieces: readonly Piece[]) => pieces.every((p) => p.type === "space" || p.type === "newline");
  const cut = (start: number, stop: number): Edit => ({ start, end: stop, text: "" });
  const before: readonly Piece[] = at > 0 ? items[at].start : [];
  const first = before.findIndex(isComma);
  if (first !== -1) {
    if (blank(before.slice(first + 1))) return [cut(before[first].offset, span.end)];
    return [cut(before[first].offset, end(before[first])), cut(span.start, span.end)];
  }
  const after: readonly Piece[] = [...((items[at]?.value as { end?: Piece[] } | undefined)?.end ?? []), ...(items[at + 1]?.start ?? [])];
  const next = after.findIndex(isComma);
  if (next === -1) return [cut(span.start, span.end)];
  const space = after[next + 1]?.type === "space" && after[next + 2]?.type !== "comment" ? end(after[next + 1]) : end(after[next]);
  if (blank(after.slice(0, next))) return [cut(span.start, space)];
  return [cut(span.start, span.end), cut(after[next].offset, space)];
}

/** Whether `offset` sits after a `#` that starts a comment on its line (start of line or after whitespace). */
function inComment(text: string, starts: number[], offset: number): boolean {
  const lineStart = starts[lineAt(starts, offset) - 1];
  const before = text.slice(lineStart, offset);
  return /(^|\s)#/.test(before);
}

function renderYaml(text: string, rel: string, fill: Fill, occ: Occurrence[]): RenderResult {
  const { values } = fill;
  const packageErrors: string[] = [];
  const refusals: string[] = [];
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, { lineCounter, prettyErrors: true, keepSourceTokens: true });
  const docList = Array.isArray(docs) ? docs : [docs];
  const parseErrors = docList.flatMap((d) => d.errors);
  if (parseErrors.length > 0) {
    for (const e of parseErrors) {
      const at = e.linePos?.[0];
      packageErrors.push(`${rel}${at === undefined ? "" : ` line ${at.line}`}: does not parse as YAML before substitution: ${yamlMessage(e.message)}`);
    }
    return { bytes: Buffer.from(text, "utf8"), packageErrors, refusals };
  }
  const spans: ScalarSpan[] = [];
  for (const doc of docList) {
    visit(doc, {
      Scalar(key, node, ancestors) {
        if (node.range === undefined || node.range === null) return;
        const inFlow = ancestors.some((a) => isCollection(a) && a.flow === true);
        const parent = ancestors.at(-1);
        const map = ancestors.at(-2);
        const keyNode = isPair(parent) ? (parent.key as { range?: [number, number, number] | null } | null) : null;
        const blockKeyStart = key === "value" && isPair(parent) && isMap(map) && map.flow !== true && keyNode?.range != null ? keyNode.range[0] : null;
        spans.push({ start: node.range[0], end: node.range[1], node, isKey: key === "key", inFlow, seq: isSeq(parent) ? parent : null, blockKeyStart });
      },
    });
  }
  const starts = lineStarts(text);
  const edits: Edit[] = [];
  const replacedScalars = new Set<ScalarSpan>();
  for (const o of occ) {
    // A left placeholder is not this render's to judge or fill; the full render judges it.
    if (fill.left(o.ns, o.name)) continue;
    const span = spans.find((s) => s.start <= o.start && o.end <= s.end);
    if (span !== undefined && span.isKey) {
      packageErrors.push(`${rel} line ${o.line}: ${written(o)} stands in a mapping key; a ${noun(o.ns)} may stand only in a value`);
      continue;
    }
    if (span !== undefined && (span.node.type === "BLOCK_LITERAL" || span.node.type === "BLOCK_FOLDED")) {
      const v = fillText(fill, o.ns, o.name);
      const held = o.ns === "param" ? refusedChar(v) : null;
      if (held !== null) refusals.push(textRefusal(o.name, held, rel, o.line, "inside a block scalar, as text"));
      edits.push({ start: o.start, end: o.end, text: v });
      continue;
    }
    if (span !== undefined) {
      replacedScalars.add(span);
      continue;
    }
    if (inComment(text, starts, o.start)) {
      const v = fillText(fill, o.ns, o.name);
      const held = o.ns === "param" ? refusedChar(v) : null;
      if (held !== null) refusals.push(textRefusal(o.name, held, rel, o.line, "in a comment, as text"));
      edits.push({ start: o.start, end: o.end, text: v });
      continue;
    }
    packageErrors.push(
      `${rel} line ${o.line}: ${written(o)} stands outside any scalar value (in a key, an anchor or a tag, or unquoted at the ` +
        `start of a value, where YAML reads { as a mapping); a ${noun(o.ns)} may stand only in a value: write "${written(o)}"`,
    );
  }
  const listsFilled = new Set<YAMLSeq>();
  for (const span of replacedScalars) {
    const source = typeof span.node.value === "string" ? span.node.value : String(span.node.value);
    const whole = /^\{\{\s*param\.([^{}]*?)\s*\}\}$/.exec(source);
    let out: string;
    const lone = whole === null ? undefined : values.get(whole[1]);
    // An anchor or a tag belongs to one value, so a list placeholder that carries one is text.
    if (lone?.type === "list" && span.seq !== null && span.node.anchor === undefined && span.node.tag === undefined) {
      const where = `${rel} line ${lineAt(starts, span.start)}: ${written({ ns: "param", name: whole![1] })}`;
      if (span.seq.flow !== true) {
        packageErrors.push(`${where} is an item of a list written with dashes; a list parameter may fill only a list written as [ … ]`);
        continue;
      }
      if (listsFilled.has(span.seq)) {
        packageErrors.push(`${where} is the second list parameter in one list; a list written as [ … ] may hold only one`);
        continue;
      }
      listsFilled.add(span.seq);
      const held = new Set(span.seq.items.filter((i): i is Scalar => isScalar(i) && i !== span.node).map((i) => fillAll(fill, i.source ?? String(i.value))));
      const items = valueText(lone.value).split(" ").filter((i) => i !== "" && !held.has(i));
      if (items.length === 0) edits.push(...removeItem(span.seq, span));
      else edits.push({ start: span.start, end: span.end, text: items.map((i) => yamlScalar(i, "PLAIN", true)).join(", ") });
      continue;
    }
    if (lone?.omitWhole === true) {
      const line = wholeKeyLine(text, starts, span);
      if (line === null) {
        packageErrors.push(
          `${rel} line ${lineAt(starts, span.start)}: ${written({ ns: "param", name: whole![1] })} is auto: cpu, which leaves its key out; ` +
            "it may stand only as the whole value of a key in a block mapping, on that key's own line",
        );
      } else edits.push({ ...line, text: "", removesLine: true });
      continue;
    }
    if (lone !== undefined && (lone.type === "boolean" || lone.type === "integer")) {
      out = valueText(lone.value);
    } else {
      out = yamlScalar(fillAll(fill, source), span.node.type, span.inFlow);
    }
    edits.push({ start: span.start, end: span.end, text: out });
  }
  if (packageErrors.length > 0) return { bytes: Buffer.from(text, "utf8"), packageErrors, refusals };
  if (edits.length === 0) return { bytes: Buffer.from(text, "utf8"), packageErrors, refusals };
  // A removed line takes any edit inside it (a placeholder in its comment) with it.
  const removed = edits.filter((e) => e.removesLine === true);
  const kept = edits.filter((e) => e.removesLine === true || !removed.some((r) => r.start <= e.start && e.end <= r.end));
  kept.sort((a, b) => a.start - b.start);
  let rendered = "";
  let at = 0;
  for (const e of kept) {
    rendered += text.slice(at, e.start) + e.text;
    at = e.end;
  }
  rendered += text.slice(at);
  if (refusals.length === 0) {
    const again = parseAllDocuments(rendered, { prettyErrors: false });
    const errs = (Array.isArray(again) ? again : [again]).flatMap((d) => d.errors);
    if (errs.length > 0) packageErrors.push(`${rel}: does not parse as YAML after substitution: ${errs[0].message.split("\n")[0]}`);
  }
  return { bytes: Buffer.from(rendered, "utf8"), packageErrors, refusals };
}

function renderText(text: string, rel: string, fill: Fill, occ: Occurrence[]): RenderResult {
  const refusals: string[] = [];
  const seen = new Set<string>();
  for (const o of occ) {
    if (o.ns !== "param" || fill.left(o.ns, o.name)) continue;
    const held = refusedChar(fillText(fill, o.ns, o.name));
    const key = `${o.name}\0${o.line}`;
    if (held !== null && !seen.has(key)) {
      seen.add(key);
      refusals.push(textRefusal(o.name, held, rel, o.line, "as text"));
    }
  }
  return { bytes: Buffer.from(fillAll(fill, text), "utf8"), packageErrors: [], refusals };
}

/** What `renderFile` may leave as written. */
export interface RenderOptions {
  /**
   * Parameters whose placeholders stay exactly as written: such a placeholder is not
   * unknown and is never filled. A YAML scalar holding only left placeholders keeps its
   * bytes (quotes included); one that mixes them with filled ones is filled for the others
   * and keeps the left text verbatim.
   */
  leave?: ReadonlySet<string>;
}

/**
 * `bytes` of the package file `rel` with every `{{ param.<name> }}` replaced by its value
 * from `values` and every `{{ credential.<name> }}` by the variable name `credentials`
 * maps it to, except the parameters `opts.leave` names. A file holding a NUL byte or
 * invalid UTF-8 comes back unchanged and is never searched. Problems come back rather
 * than being thrown; when there are any, the returned bytes are not to be written.
 */
export function renderFile(
  rel: string,
  bytes: Buffer,
  values: ReadonlyMap<string, SubstitutionValue>,
  credentials: ReadonlyMap<string, string> = new Map(),
  opts: RenderOptions = {},
): RenderResult {
  const leave = opts.leave ?? new Set<string>();
  return renderWith(rel, bytes, { values, credentials, left: (ns, name) => ns === "param" && leave.has(name) });
}

/**
 * `bytes` with only the parameters `values` names filled in (the YAML and text rules of
 * `renderFile`); every other `{{ … }}`, of either namespace, stays exactly as written and
 * is never an error. For filling a placeholder an install left in a file it placed.
 */
export function fillNamedParameters(rel: string, bytes: Buffer, values: ReadonlyMap<string, SubstitutionValue>): RenderResult {
  return renderWith(rel, bytes, { values, credentials: new Map(), left: (ns, name) => ns !== "param" || !values.has(name) });
}

function renderWith(rel: string, bytes: Buffer, fill: Fill): RenderResult {
  const text = textOf(bytes);
  if (text === null) return { bytes, packageErrors: [], refusals: [] };
  const occ = occurrences(text);
  if (occ.length === 0 || occ.every((o) => fill.left(o.ns, o.name))) return { bytes, packageErrors: [], refusals: [] };
  const unknown = unknownPlaceholders(occ, rel, {
    has: (ns, name) => fill.left(ns, name) || (ns === "param" ? fill.values.has(name) : fill.credentials.has(name)),
  });
  if (unknown.length > 0) return { bytes, packageErrors: unknown, refusals: [] };
  return isYamlFile(rel) ? renderYaml(text, rel, fill, occ) : renderText(text, rel, fill, occ);
}

/** The names of the `{{ param.<name> }}` placeholders in `bytes`, in order of first use; none for a file that is not text. */
export function parameterPlaceholders(bytes: Buffer): string[] {
  const text = textOf(bytes);
  if (text === null) return [];
  const out: string[] = [];
  for (const o of occurrences(text)) if (o.ns === "param" && !out.includes(o.name)) out.push(o.name);
  return out;
}

/** Each `{{ param.<name> }}` in `bytes` with its line, in order; none for a file that is not text. */
export function parameterOccurrences(bytes: Buffer): { name: string; line: number }[] {
  const text = textOf(bytes);
  if (text === null) return [];
  return occurrences(text)
    .filter((o) => o.ns === "param")
    .map((o) => ({ name: o.name, line: o.line }));
}

/** Every unknown placeholder of either namespace in the package's text files, without values: for the check before any value is resolved. */
export function unknownParameterErrors(
  files: readonly PackageFileBytes[],
  declared: ReadonlySet<string>,
  declaredCredentials: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  for (const f of files) {
    const text = textOf(f.bytes);
    if (text === null) continue;
    out.push(...unknownPlaceholders(occurrences(text), f.rel, { has: (ns, name) => (ns === "param" ? declared.has(name) : declaredCredentials.has(name)) }));
  }
  return out;
}

/**
 * Every unknown placeholder of either namespace in one line of `package.yaml` (an
 * `after_install` line, a credential's description), each as `<field>: {{ … }} names no …`.
 */
export function unknownLineErrors(field: string, line: string, declared: ReadonlySet<string>, declaredCredentials: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(ANY_PLACEHOLDER)) {
    const o = { ns: m[1] as Namespace, name: m[2] };
    if (!(o.ns === "param" ? declared : declaredCredentials).has(o.name)) out.push(`${field}: ${written(o)} names no ${noun(o.ns)} the package declares`);
  }
  return out;
}

/** `line` with each placeholder of either namespace filled, for printing (any character allowed); an unknown one is left as written. */
export function fillLine(line: string, values: ReadonlyMap<string, SubstitutionValue>, credentials: ReadonlyMap<string, string> = new Map()): string {
  return line.replace(ANY_PLACEHOLDER, (m, ns: Namespace, name: string) => {
    if (ns === "credential") return credentials.get(name) ?? m;
    const v = values.get(name);
    return v === undefined ? m : valueText(v.value);
  });
}
