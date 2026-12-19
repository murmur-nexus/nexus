// Line-level syntax highlighter for common languages.
//
// Returns the input line with ANSI *foreground* colour codes applied.
// Background is intentionally NOT set here — the caller (DiffView) controls
// background and re-injects it after every \x1b[0m reset.
//
// Supported: typescript / javascript / python / rust
// Fallback:  plain — returned unchanged

export type Language = "typescript" | "javascript" | "python" | "rust" | "plain";

// ── Language detection ────────────────────────────────────────────────────────

const EXT_MAP: Record<string, Language> = {
  ts: "typescript", tsx: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python",
  rs: "rust",
};

export function detectLanguage(path: string): Language {
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  return EXT_MAP[ext] ?? "plain";
}

// ── ANSI colour codes (256-colour foreground) ─────────────────────────────────
//
//  KW  keyword     #af87ff  light purple  (141)
//  ST  string      #d7d787  pale gold     (186)
//  CM  comment     #767676  medium gray   (243)
//  NU  number      #d7afff  light mauve   (183)
//  FN  fn/call     #87d7ff  sky blue      (117)
//  TY  type/class  #87d7ff  sky blue      (117)
//  RS  full reset

const KW = "\x1b[38;5;141m";
const ST = "\x1b[38;5;186m";
const CM = "\x1b[38;5;243m";
const NU = "\x1b[38;5;183m";
const FN = "\x1b[38;5;117m";
const TY = "\x1b[38;5;117m";
const RS = "\x1b[0m";

// ── Keyword sets ──────────────────────────────────────────────────────────────

const TS_KW = new Set([
  "break","case","catch","class","const","continue","debugger","default",
  "delete","do","else","export","extends","finally","for","from","function",
  "if","import","in","instanceof","let","new","of","return","static","super",
  "switch","this","throw","try","typeof","var","void","while","with","yield",
  "abstract","as","async","await","declare","enum","implements","interface",
  "module","namespace","override","readonly","type",
  "true","false","null","undefined","NaN","Infinity",
]);
const TS_TY = new Set([
  "string","number","boolean","object","symbol","bigint","any","never",
  "unknown","void",
  "Array","Promise","Record","Map","Set","Error","Date","RegExp",
]);

const PY_KW = new Set([
  "False","None","True","and","as","assert","async","await","break","class",
  "continue","def","del","elif","else","except","finally","for","from",
  "global","if","import","in","is","lambda","nonlocal","not","or","pass",
  "raise","return","try","while","with","yield",
]);

const RS_KW = new Set([
  "as","async","await","break","const","continue","crate","dyn","else","enum",
  "extern","false","fn","for","if","impl","in","let","loop","match","mod",
  "move","mut","pub","ref","return","self","Self","static","struct","super",
  "trait","true","type","unsafe","use","where","while",
]);

// ── Public entry point ────────────────────────────────────────────────────────

export function highlightLine(line: string, lang: Language): string {
  if (lang === "plain") return line;
  return walk(line, lang);
}

// ── Tokeniser ─────────────────────────────────────────────────────────────────

function walk(line: string, lang: Language): string {
  const parts: string[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    // ── Comment ───────────────────────────────────────────────────────────────

    // Single-line: // (TS/RS)
    if (lang !== "python" && ch === "/" && line[i + 1] === "/") {
      parts.push(CM + line.slice(i) + RS);
      break;
    }
    // Single-line: # (Python)
    if (lang === "python" && ch === "#") {
      parts.push(CM + line.slice(i) + RS);
      break;
    }
    // Inline block comment: /* ... */
    if (lang !== "python" && ch === "/" && line[i + 1] === "*") {
      const close = line.indexOf("*/", i + 2);
      if (close !== -1) {
        parts.push(CM + line.slice(i, close + 2) + RS);
        i = close + 2;
        continue;
      }
      parts.push(CM + line.slice(i) + RS);
      break;
    }

    // ── String ────────────────────────────────────────────────────────────────

    // Python triple-quote strings (simplified: match on the same line or consume to EOL)
    if (lang === "python") {
      const tripleD = line.slice(i, i + 3) === '"""';
      const tripleS = line.slice(i, i + 3) === "'''";
      if (tripleD || tripleS) {
        const q = tripleD ? '"""' : "'''";
        const close = line.indexOf(q, i + 3);
        const end = close !== -1 ? close + 3 : line.length;
        parts.push(ST + line.slice(i, end) + RS);
        i = end;
        continue;
      }
    }
    // Standard string / template literal
    if (ch === '"' || ch === "'" || (ch === "`" && lang !== "python")) {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") { j += 2; continue; }
        if (line[j] === ch)   { j++;    break;    }
        j++;
      }
      parts.push(ST + line.slice(i, j) + RS);
      i = j;
      continue;
    }

    // ── Number ────────────────────────────────────────────────────────────────

    // Only match at a digit that is NOT preceded by an identifier character
    if (/\d/.test(ch) && (i === 0 || !/[\w$]/.test(line[i - 1]))) {
      let j = i;
      if (/^0[xXbBoO]/.test(line.slice(i, i + 2))) {
        j += 2;
        while (j < line.length && /[\da-fA-F_]/.test(line[j])) j++;
      } else {
        while (j < line.length && /[\d_]/.test(line[j])) j++;
        if (line[j] === ".") {
          j++;
          while (j < line.length && /[\d_]/.test(line[j])) j++;
        }
        if (/[eE]/.test(line[j] ?? "")) {
          j++;
          if (/[+\-]/.test(line[j] ?? "")) j++;
          while (j < line.length && /\d/.test(line[j])) j++;
        }
        // Rust numeric type suffix: u8, i32, f64, usize, …
        if (lang === "rust") {
          const m = /^[uif](8|16|32|64|128|size)/.exec(line.slice(j));
          if (m) j += m[0].length;
        }
      }
      parts.push(NU + line.slice(i, j) + RS);
      i = j;
      continue;
    }

    // ── Identifier ────────────────────────────────────────────────────────────

    // Rust lifetime: 'a, 'static — before the general string check
    if (lang === "rust" && ch === "'" && /[a-zA-Z_]/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      while (j < line.length && /\w/.test(line[j])) j++;
      parts.push(TY + line.slice(i, j) + RS);
      i = j;
      continue;
    }
    // Python decorator: @name
    if (lang === "python" && ch === "@") {
      let j = i + 1;
      while (j < line.length && /[\w.]/.test(line[j])) j++;
      parts.push(KW + line.slice(i, j) + RS);
      i = j;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      // Skip property-access identifiers (foo.bar → don't colour 'bar')
      if (i > 0 && line[i - 1] === ".") {
        let j = i;
        while (j < line.length && /[\w$]/.test(line[j])) j++;
        parts.push(line.slice(i, j));
        i = j;
        continue;
      }

      let j = i;
      while (j < line.length && /[\w$]/.test(line[j])) j++;
      const word = line.slice(i, j);

      let color: string | null = null;
      if (lang === "typescript" || lang === "javascript") {
        if      (TS_KW.has(word)) color = KW;
        else if (TS_TY.has(word)) color = TY;
      } else if (lang === "python") {
        if (PY_KW.has(word)) color = KW;
      } else if (lang === "rust") {
        if (RS_KW.has(word)) color = KW;
      }

      if (!color) {
        if (/^[A-Z]/.test(word)) {
          // Capitalised → likely a type / class name
          color = TY;
        } else {
          // Check for a following `(` (function call / definition)
          let k = j;
          while (k < line.length && line[k] === " ") k++;
          if (line[k] === "(") color = FN;
        }
      }

      parts.push(color ? color + word + RS : word);
      i = j;
      continue;
    }

    // ── Fallthrough ───────────────────────────────────────────────────────────
    parts.push(ch);
    i++;
  }

  return parts.join("");
}
