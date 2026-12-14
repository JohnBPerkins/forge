/**
 * Forge's own syntax highlighting, shared by the diff viewer and the code
 * viewer: a few rules per language (keywords, strings, comments, numbers),
 * not a grammar engine, to keep the app bundle small.
 */

const KEYWORDS: Record<string, string> = {
  js: "async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield type interface enum implements private public readonly as",
  py: "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self",
  go: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false",
  rs: "as async await break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
  sh: "if then else elif fi for while do done case esac in function return local export set unset echo exit",
  sql: "select from where and or not insert into values update set delete create table index alter drop join left right inner outer on group by order limit as null primary key references",
};
const LANG: Record<string, keyof typeof KEYWORDS | "json" | "yaml" | "css" | "md" | null> = {
  ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", java: "js", kt: "js", c: "js", h: "js", cpp: "js", cs: "js", swift: "js",
  py: "py", go: "go", rs: "rs", sh: "sh", bash: "sh", zsh: "sh", sql: "sql", json: "json", yaml: "yaml", yml: "yaml", toml: "yaml", css: "css", md: "md",
};
export const langOf = (path: string) => LANG[path.split(".").at(-1)?.toLowerCase() ?? ""] ?? null;
const hashComments = new Set(["py", "sh", "yaml"]);

export type Tok = { cls: string | null; text: string };

/** Split one line into highlighted tokens. Each line on its own: a comment that spans lines shows plain after its first. */
export function highlight(text: string, lang: ReturnType<typeof langOf>): Tok[] {
  if (lang === null || lang === "md" || text.length > 2000) return [{ cls: null, text }];
  const words = new Set((KEYWORDS[lang as string] ?? "").split(" "));
  const comment = hashComments.has(lang as string) ? "#[^\\n]*" : lang === "sql" ? "--[^\\n]*" : lang === "json" ? "(?!)" : "\\/\\/[^\\n]*|\\/\\*.*?(?:\\*\\/|$)";
  const re = new RegExp(`(${comment})|("(?:\\\\.|[^"\\\\])*"?|'(?:\\\\.|[^'\\\\])*'?|\`(?:\\\\.|[^\`\\\\])*\`?)|(\\b\\d[\\d_.xXa-fA-F]*\\b)|([A-Za-z_$][\\w$]*)`, "g");
  const out: Tok[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ cls: null, text: text.slice(last, m.index) });
    const cls = m[1] !== undefined ? "hl-com" : m[2] !== undefined ? "hl-str" : m[3] !== undefined ? "hl-num" : words.has(m[4]!) ? "hl-kw" : null;
    out.push({ cls, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ cls: null, text: text.slice(last) });
  return out;
}

export type Lang = ReturnType<typeof langOf>;
