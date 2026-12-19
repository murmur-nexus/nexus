// Pure logic for scripts/docs-check.mjs: which Markdown files are docs, which links and anchors
// they hold, and which `nexus transit <command>` names they mention. Nothing here imports from
// src/; the CLI passes the command list in.

import fs from 'node:fs';
import path from 'node:path';

/** Folders never read, wherever they appear. */
const SKIPPED_DIRS = new Set(['site', 'node_modules', 'dist', '.nexus', '.git']);

/** The links into this repository on GitHub that are checked as files of the checkout. */
const REPO_BLOB = /^https:\/\/github\.com\/murmur-nexus\/nexus\/blob\/main\/([^#?]*)(?:#(.*))?$/;

/**
 * @typedef {{ file: string, line: number, text: string, why: string }} Finding
 * `file` is absolute; `line` is 1-based; `text` is the href or the `nexus transit <word>` as
 * written; `why` is `no such file`, `no anchor #<a> in <target>` or `not a nexus transit command`.
 */

/** Every `.md` under `dir`, recursively, skipping {@link SKIPPED_DIRS}. */
function markdownUnder(dir) {
  /** @type {string[]} */
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...markdownUnder(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

/** The `.md` files directly in `dir`. */
function markdownIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => path.join(dir, e.name));
}

/**
 * The docs of the repository at `root`, as absolute sorted paths.
 * - `live`: README.md, presets/transit/README.md, docs/README.md,
 *   every `.md` under docs/content/ and the `.md` files in
 *   docs/transit/ (the specs that describe nexus as it is).
 * - `records`: docs/adr/*.md, the decisions still in force.
 * - `archive`: every `.md` under docs/archive/, history.
 * @param {string} root
 * @returns {{ live: string[], records: string[], archive: string[] }}
 */
export function docFileSets(root) {
  const single = ['README.md', 'presets/transit/README.md', 'docs/README.md']
    .map((p) => path.join(root, p))
    .filter((p) => fs.existsSync(p));
  const live = [...single, ...markdownUnder(path.join(root, 'docs', 'content')), ...markdownIn(path.join(root, 'docs', 'transit'))];
  return {
    live: [...new Set(live)].sort(),
    records: markdownIn(path.join(root, 'docs', 'adr')).sort(),
    archive: markdownUnder(path.join(root, 'docs', 'archive')).sort(),
  };
}

/**
 * The lines of a Markdown text with whether each is inside (or opens or closes) a fenced code
 * block. A fence is a line whose first non-blank characters are three or more backticks or
 * tildes, at any indent (list items indent theirs); it closes on a line of the same character,
 * at least as long, with nothing after it.
 * @param {string} text
 * @returns {{ line: string, fenced: boolean }[]}
 */
function fencedLines(text) {
  /** @type {{ line: string, fenced: boolean }[]} */
  const out = [];
  /** @type {{ ch: string, len: number } | null} */
  let open = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open === null) {
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        open = { ch: m[1][0], len: m[1].length };
        out.push({ line, fenced: true });
      } else {
        out.push({ line, fenced: false });
      }
    } else {
      if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === '') open = null;
      out.push({ line, fenced: true });
    }
  }
  return out;
}

/** The line with every inline code span blanked out. */
function withoutInlineCode(line) {
  return line.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (s) => ' '.repeat(s.length));
}

/** The visible text of a heading: inline-code backticks, link syntax, HTML tags and `*` dropped. */
function headingText(heading) {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`/g, '')
    .replace(/\*/g, '');
}

/**
 * The id Python-Markdown's `toc` extension (as mkdocs configures it) gives a heading, before
 * repeats are numbered.
 * @param {string} heading
 * @returns {string}
 */
export function slugMkdocs(heading) {
  const ascii = headingText(heading).normalize('NFKD').replace(/[^\x00-\x7f]/g, '');
  return ascii
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '-');
}

/**
 * The anchor GitHub gives a heading, before repeats are numbered.
 * @param {string} heading
 * @returns {string}
 */
export function slugGithub(heading) {
  return headingText(heading)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}

/** A heading line's text, or null: ATX only, closing `#`s and a trailing `{…}` attribute list dropped. */
function atxHeading(line) {
  const m = /^ {0,3}#{1,6}(?:\s+(.*?))?\s*$/.exec(line);
  if (!m) return null;
  return (m[1] ?? '')
    .replace(/\s+#+$/, '')
    .replace(/\s*\{\s*:?\s*[#.][^}]*\}$/, '')
    .trim();
}

/** Numbers repeats of a slug the way `suffix` says; returns the slug for this occurrence. */
function numbered(seen, slug, suffix) {
  const n = seen.get(slug) ?? 0;
  seen.set(slug, n + 1);
  return n === 0 ? slug : suffix(slug, n);
}

/**
 * Every anchor a link may name in `file`: each heading's mkdocs and GitHub slug (repeats
 * numbered `_1`, `_2` and `-1`, `-2`), every `{#id}` attribute, and every `<a id>` and
 * `<a name>`. Headings inside fenced code are not headings.
 * @param {string} file
 * @returns {Set<string>}
 */
export function anchorsOf(file) {
  /** @type {Set<string>} */
  const anchors = new Set();
  const mk = new Map();
  const gh = new Map();
  for (const { line, fenced } of fencedLines(fs.readFileSync(file, 'utf8'))) {
    if (fenced) continue;
    const heading = atxHeading(line);
    if (heading !== null) {
      anchors.add(numbered(mk, slugMkdocs(heading), (s, n) => `${s}_${n}`));
      anchors.add(numbered(gh, slugGithub(heading), (s, n) => `${s}-${n}`));
    }
    const plain = withoutInlineCode(line);
    for (const m of plain.matchAll(/\{[^}]*?#([\w-]+)[^}]*\}/g)) anchors.add(m[1]);
    for (const m of plain.matchAll(/<a\s[^>]*?\b(?:id|name)\s*=\s*["']([^"']+)["']/gi)) anchors.add(m[1]);
  }
  return anchors;
}

/** The hrefs of the links on one line (inline code already blanked). */
function hrefsOn(line) {
  /** @type {string[]} */
  const hrefs = [];
  for (const m of line.matchAll(/\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) hrefs.push(m[1]);
  const def = /^ {0,3}\[([^\]^][^\]]*)\]:\s*(<[^>]*>|\S+)/.exec(line);
  if (def) hrefs.push(def[2]);
  return hrefs.map((h) => (h.startsWith('<') && h.endsWith('>') ? h.slice(1, -1) : h));
}

/**
 * Follows every link in `files`: inline `[text](href)` and `[text](href "title")` links and
 * reference definitions `[label]: href`, outside fenced code and inline code. External URLs are
 * skipped, except `https://github.com/murmur-nexus/nexus/blob/main/<path>`, which is checked as
 * `<root>/<path>`. An href holding `{{` is skipped. A relative href resolves against the linking
 * file's folder; its target must exist, and an anchor on a `.md` target must be one of
 * {@link anchorsOf}. `onTarget`, when given, is called with each followed link's resolved
 * target path, the linking file and its line, whether or not the target exists.
 * @param {string} root
 * @param {string[]} files
 * @param {{ onTarget?: (target: string, file: string, line: number) => void }} [options]
 * @returns {{ files: number, links: number, anchored: number, broken: Finding[] }}
 */
export function checkLinks(root, files, options = {}) {
  /** @type {Map<string, Set<string>>} */
  const anchorCache = new Map();
  const anchorsFor = (target) => {
    let set = anchorCache.get(target);
    if (set === undefined) {
      set = anchorsOf(target);
      anchorCache.set(target, set);
    }
    return set;
  };
  /** @type {Finding[]} */
  const broken = [];
  let links = 0;
  let anchored = 0;
  for (const file of files) {
    const lines = fencedLines(fs.readFileSync(file, 'utf8'));
    lines.forEach(({ line, fenced }, i) => {
      if (fenced) return;
      for (const href of hrefsOn(withoutInlineCode(line))) {
        if (href.includes('{{')) continue;
        /** @type {string} */
        let target;
        /** @type {string | undefined} */
        let anchor;
        const blob = REPO_BLOB.exec(href);
        if (blob) {
          target = path.join(root, decodeURIComponent(blob[1]));
          anchor = blob[2];
        } else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
          continue;
        } else {
          const hash = href.indexOf('#');
          const rel = decodeURIComponent(hash === -1 ? href : href.slice(0, hash));
          anchor = hash === -1 ? undefined : href.slice(hash + 1);
          target = rel === '' ? file : rel.startsWith('/') ? path.join(root, rel) : path.resolve(path.dirname(file), rel);
        }
        links += 1;
        options.onTarget?.(target, file, i + 1);
        if (!fs.existsSync(target)) {
          broken.push({ file, line: i + 1, text: href, why: 'no such file' });
          continue;
        }
        if (anchor === undefined || anchor === '') continue;
        anchored += 1;
        if (target.endsWith('.md') && fs.statSync(target).isFile() && !anchorsFor(target).has(anchor)) {
          broken.push({ file, line: i + 1, text: href, why: `no anchor #${anchor} in ${path.relative(root, target)}` });
        }
      }
    });
  }
  return { files: files.length, links, anchored, broken };
}

/**
 * Every `nexus transit <word>` in `files` outside fenced code (inline code included), where
 * `<word>` is lowercase letters and hyphens, each part of `a|b|c` counted. A word directly
 * followed by `:` is a printed message prefix, not a command, and is skipped. Each word
 * `isCommand` rejects is a finding.
 * @param {string[]} files
 * @param {(word: string) => boolean} isCommand
 * @returns {{ names: number, unknown: Finding[] }}
 */
export function checkCommandNames(files, isCommand) {
  /** @type {Finding[]} */
  const unknown = [];
  let names = 0;
  for (const file of files) {
    fencedLines(fs.readFileSync(file, 'utf8')).forEach(({ line, fenced }, i) => {
      if (fenced) return;
      for (const m of line.matchAll(/\bnexus transit ([a-z][a-z-]*(?:\|[a-z][a-z-]*)*)/g)) {
        if (line[m.index + m[0].length] === ':') continue;
        for (const word of m[1].split('|')) {
          names += 1;
          if (!isCommand(word)) unknown.push({ file, line: i + 1, text: `nexus transit ${word}`, why: 'not a nexus transit command' });
        }
      }
    });
  }
  return { names, unknown };
}

/**
 * The report scripts/docs-check.mjs prints: a summary line, one line per finding with its path
 * relative to `root`, and `broken: <count>`.
 * @param {{ root: string, sets: { live: string[], records: string[], archive: string[] },
 *   links: { files: number, links: number, anchored: number, broken: Finding[] },
 *   names: { names: number, unknown: Finding[] } }} report
 * @returns {string}
 */
export function formatReport({ root, sets, links, names }) {
  const total = sets.live.length + sets.records.length + sets.archive.length;
  const findings = [...links.broken, ...names.unknown];
  return [
    `docs check: ${total} files (${sets.live.length} live, ${sets.records.length} ADRs, ${sets.archive.length} archive), ` +
      `${links.links} links (${links.anchored} with an anchor), ${names.names} nexus transit command names`,
    ...findings.map((f) => `${path.relative(root, f.file)}:${f.line}: ${f.text}: ${f.why}`),
    `broken: ${findings.length}`,
    '',
  ].join('\n');
}
