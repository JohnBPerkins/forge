/**
 * Blame's gutter (Ticket 35), pure: consecutive lines from one commit become a
 * group, and each group gets a short label: the ticket for a line Forge wrote,
 * the author and age for any other.
 */
import type { CodeBlameRange } from "../server/code";

export interface BlameGroup {
  /** 1-based lines, inclusive. */
  start: number;
  end: number;
  range: CodeBlameRange;
}

/** Ranges sorted by line, with neighbours from the same commit joined into one group. */
export function groupBlame(ranges: readonly CodeBlameRange[]): BlameGroup[] {
  const out: BlameGroup[] = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last !== undefined && last.range.commit === r.commit && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else out.push({ start: r.start, end: r.end, range: r });
  }
  return out;
}

/** The group holding a line, or null; groups are sorted, so this is a binary search. */
export function groupAt(groups: readonly BlameGroup[], line: number): BlameGroup | null {
  let lo = 0;
  let hi = groups.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const g = groups[mid]!;
    if (line < g.start) hi = mid - 1;
    else if (line > g.end) lo = mid + 1;
    else return g;
  }
  return null;
}

/** How long ago a unix time was, in the largest whole unit: `3d`, `2mo`, `1y`. */
export function age(seconds: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.floor(now / 1000 - seconds));
  for (const [n, unit] of [
    [31_536_000, "y"],
    [2_592_000, "mo"],
    [604_800, "w"],
    [86_400, "d"],
    [3_600, "h"],
    [60, "m"],
  ] as const)
    if (s >= n) return `${Math.floor(s / n)}${unit}`;
  return "now";
}

/** A title cut to `max` characters, with an ellipsis when cut. */
export const shortTitle = (title: string, max = 24) => (title.length <= max ? title : `${title.slice(0, max - 1).trimEnd()}…`);

/** The gutter's label: `#12 Short title` for Forge's lines, `Alice · 3d` for others. */
export function blameLabel(g: BlameGroup, now: number = Date.now()): string {
  const o = g.range.origin;
  return o !== null ? `#${o.ticket.id} ${shortTitle(o.ticket.title)}` : `${g.range.author || "unknown"} · ${age(g.range.authorTime, now)}`;
}
