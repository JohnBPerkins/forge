/**
 * Where the app is, as the URL's hash: `#/work?project=forge&t=33`. Reloading,
 * Back and a pasted link all land in the same place. `#/t/33` is a link to a
 * ticket wherever it is; the app sends it to the view that has it.
 */

/**
 * The sidebar's places. work, epics, history and rules can be scoped to a project; rules must be.
 * code is the code viewer, whose own links (`#/code/<project>/…`, src/app/code-link.ts) say where in it.
 */
export const SECTIONS = ["needs_you", "work", "epics", "history", "rules", "problems", "usage", "code", "schedules", "settings"] as const;
export type Section = (typeof SECTIONS)[number];

/** Which of the work is listed: active (needs you, running, queued), the backlog, or everything. */
export type Show = "active" | "backlog" | "all";

export interface Route {
  section: Section;
  project: string | null;
  /** The ticket picked in the list, or null for none. */
  pick: number | null;
  show: Show;
  /** What the list is searched for. */
  q: string;
}

export const HOME: Route = { section: "needs_you", project: null, pick: null, show: "active", q: "" };

const SLUG: Record<Section, string> = {
  needs_you: "needs-you",
  work: "work",
  epics: "epics",
  history: "history",
  rules: "rules",
  problems: "problems",
  usage: "usage",
  code: "code",
  schedules: "schedules",
  settings: "settings",
};

/** The route a hash names, or `{ ticket }` for a link to one ticket. Anything unknown is Needs you. */
export function parseHash(hash: string): Route | { ticket: number } {
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
  const t = /^t\/(\d+)$/.exec(path);
  if (t !== null) return { ticket: Number(t[1]) };
  const section = SECTIONS.find((s) => SLUG[s] === path) ?? "needs_you";
  const p = new URLSearchParams(query);
  const project = p.get("project");
  const pick = Number(p.get("t"));
  const show = p.get("show");
  const route: Route = {
    section,
    project: project !== null && project !== "" ? project : null,
    pick: Number.isInteger(pick) && pick > 0 ? pick : null,
    show: show === "backlog" || show === "all" ? show : "active",
    q: p.get("q") ?? "",
  };
  // A project's rules need a project; without one, there's nothing to show.
  return route.section === "rules" && route.project === null ? { ...route, section: "work" } : route;
}

/** The hash for a route, leaving out what's at its default. */
export function toHash(r: Route): string {
  const p = new URLSearchParams();
  if (r.project !== null) p.set("project", r.project);
  if (r.show !== "active") p.set("show", r.show);
  if (r.q !== "") p.set("q", r.q);
  if (r.pick !== null) p.set("t", String(r.pick));
  const q = p.toString();
  return `#/${SLUG[r.section]}${q === "" ? "" : `?${q}`}`;
}

/** The link to a ticket, wherever it is. */
export const ticketHref = (id: number) => `#/t/${id}`;

/** Ticket numbers typed as "#12, 14 #15": the numbers, or null if anything else is there. */
export function ticketList(text: string): number[] | null {
  const parts = text.split(/[\s,]+/).filter((p) => p !== "");
  const ids = parts.map((p) => /^#?(\d+)$/.exec(p)?.[1]);
  return ids.every((n) => n !== undefined && Number(n) > 0) ? ids.map(Number) : null;
}

/** Text split into strings and ticket references (`#12`), for showing each reference as a link. */
export function ticketRefs(text: string): (string | { id: number })[] {
  const out: (string | { id: number })[] = [];
  let last = 0;
  // Not inside a word or a URL fragment: "#12" alone, after a space, a bracket or a quote.
  for (const m of text.matchAll(/(^|[\s(["'])#(\d+)\b/g)) {
    const start = m.index + m[1]!.length;
    if (start > last) out.push(text.slice(last, start));
    out.push({ id: Number(m[2]) });
    last = start + 1 + m[2]!.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
