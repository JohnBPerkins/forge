/**
 * Git's unified diff as data, for the diff viewer (Phase 4 task 6): files,
 * hunks and lines with their numbers on each side. Forge draws it itself.
 */

export interface DiffLine {
  /** " " context, "+" added, "-" removed. */
  kind: " " | "+" | "-";
  text: string;
  /** The line's number in the old file, or null for an added line. */
  old: number | null;
  /** The line's number in the new file, or null for a removed line. */
  new: number | null;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  /** The file's path after the change (before it, for a deleted file). */
  path: string;
  /** Its path before a rename, else null. */
  oldPath: string | null;
  status: "added" | "deleted" | "modified" | "renamed";
  binary: boolean;
  additions: number;
  deletions: number;
  /** The new version's blob id from the `index` line, or null; a "viewed" mark holds while it stays the same. */
  blob: string | null;
  hunks: DiffHunk[];
  /** Too big to show: its lines are left out. */
  large: boolean;
}

/** Past this many changed lines, a file is shown as too large. */
export const MAX_FILE_LINES = 4000;

const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1).replace(/\\(.)/g, "$1") : p);
const strip = (p: string) => unquote(p).replace(/^[ab]\//, "");

/** Parse `git diff` output (no colour). */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldN = 0;
  let newN = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git (\S+|"[^"]+") (\S+|"[^"]+")$/.exec(raw);
      file = { path: m === null ? raw.slice(11) : strip(m[2]!), oldPath: null, status: "modified", binary: false, additions: 0, deletions: 0, blob: null, hunks: [], large: false };
      files.push(file);
      hunk = null;
      continue;
    }
    if (file === null) continue;
    if (hunk === null) {
      if (raw.startsWith("new file mode")) file.status = "added";
      else if (raw.startsWith("deleted file mode")) file.status = "deleted";
      else if (raw.startsWith("rename from ")) {
        file.oldPath = unquote(raw.slice(12));
        file.status = "renamed";
      } else if (raw.startsWith("rename to ")) file.path = unquote(raw.slice(10));
      else if (raw.startsWith("index ")) {
        const blob = /^index [0-9a-f]+\.\.([0-9a-f]+)/.exec(raw)?.[1];
        file.blob = blob === undefined || /^0+$/.test(blob) ? null : blob;
      } else if (raw.startsWith("Binary files ")) file.binary = true;
      else if (raw.startsWith("--- ") && file.status === "deleted") file.path = strip(raw.slice(4));
    }
    if (raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      oldN = Number(m?.[1] ?? 0);
      newN = Number(m?.[2] ?? 0);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === null) continue;
    const kind = raw[0];
    if (kind === "+") {
      file.additions++;
      hunk.lines.push({ kind: "+", text: raw.slice(1), old: null, new: newN++ });
    } else if (kind === "-") {
      file.deletions++;
      hunk.lines.push({ kind: "-", text: raw.slice(1), old: oldN++, new: null });
    } else if (kind === " ") {
      hunk.lines.push({ kind: " ", text: raw.slice(1), old: oldN++, new: newN++ });
    }
    // "\ No newline at end of file" and anything else adds no line.
  }
  for (const f of files) {
    if (f.additions + f.deletions > MAX_FILE_LINES) {
      f.large = true;
      f.hunks = [];
    }
  }
  return files;
}
