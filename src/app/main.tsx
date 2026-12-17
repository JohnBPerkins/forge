/**
 * The main window, built to docs/design/main.dc.html: a sidebar (Needs you,
 * Running, Queued, the projects), a list, and the selected item. Everything
 * comes from the admin API and refreshes on each audit event.
 */
import { render, type ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { checkLine, type CheckResult } from "../checks/types";
import * as api from "./api";
import { Usage } from "./usage";
import { DiffView, type Commenting } from "./diff";
import { CodeView } from "./code";
import { citationLink, citations, citeLink, codeHref, formatLines, parseCodeHash, type CodeLink } from "./code-link";
import type { Board, Decision, DecisionKind, DiffLine, EpicPhase, EpicView, FocusQueue, HistoryRow, Item, LogLine, Occurrence, OwnerStep, PlannedEpic, PlannedTicket, Problem, ProblemStatus, ProjectDetail, Spec, TicketDetail } from "./api";
import { HOME, parseHash, ticketHref, ticketList, ticketRefs, toHash, type Route, type Section, type Show } from "./route";

const ICONS = {
  needs_you: "M2 9.5l1.8-5.6c.1-.4.5-.7 1-.7h6.4c.5 0 .9.3 1 .7L14 9.5v3.3c0 .5-.4.9-.9.9H2.9c-.5 0-.9-.4-.9-.9zM2 9.5h3.6l.8 1.6h3.2l.8-1.6H14",
  work: "M5.6 4h8M5.6 8h8M5.6 12h8M2.4 4h.6M2.4 8h.6M2.4 12h.6",
  epics: "M8 2.2l6 3.1-6 3.1-6-3.1zM2 8.3l6 3.1 6-3.1M2 11.1l6 3.1 6-3.1",
  history: "M2.7 8a5.3 5.3 0 1 0 1.5-3.7M2.4 2.4v2.9h2.9M8 5v3.2l2.1 1.3",
  problems: "M8 2.2l6.2 11H1.8zM8 6.4v3.4M8 11.6v.4",
  usage: "M2.5 13.5h11M4 11V8M7 11V4.5M10 11V6.5M13 11V3",
  schedules: "M2.5 4h11v9.5h-11zM2.5 6.8h11M5.2 2.5V5M10.8 2.5V5M5 9.3h1.4M7.3 9.3h1.4M9.6 9.3h1.4M5 11.4h1.4M7.3 11.4h1.4",
  settings: "M8 5.9a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 0 0 0-4.2zM8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2",
  folder: "M1.8 4.2c0-.6.4-1 1-1h3.3l1.4 1.5h5.7c.6 0 1 .4 1 1v6.6c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z",
  plus: "M8 4v8M4 8h8",
  compose: "M9.5 2.5h-6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-6M12.2 1.8l2 2L8 10H6V8z",
  code: "M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3l-2 10",
};

/** The sidebar's places, in order. The first four list tickets; Work, Epics and History can be a project's. */
const SECTIONS: { id: Section; label: string }[] = [
  { id: "needs_you", label: "Needs you" },
  { id: "work", label: "Work" },
  { id: "epics", label: "Epics" },
  { id: "history", label: "History" },
  { id: "problems", label: "Problems" },
  { id: "usage", label: "Usage" },
  { id: "code", label: "Code" },
  { id: "schedules", label: "Schedules" },
  { id: "settings", label: "Settings" },
];
const PROJECT_TABS: { id: Section; label: string }[] = [
  { id: "work", label: "Work" },
  { id: "epics", label: "Epics" },
  { id: "history", label: "History" },
  { id: "rules", label: "Rules" },
];
const labelOf = (s: Section) => SECTIONS.find((x) => x.id === s)?.label ?? PROJECT_TABS.find((x) => x.id === s)?.label ?? "";

/** The Work list's groups, in the order a ticket moves through them, and which filter shows each. */
const GROUPS: { kinds: Item["kind"][]; label: string; show: Show[] }[] = [
  { kinds: ["needs_you", "pr"], label: "Needs you", show: ["active", "all"] },
  { kinds: ["running"], label: "Running", show: ["active", "all"] },
  { kinds: ["queued"], label: "Queued", show: ["active", "all"] },
  { kinds: ["backlog"], label: "Backlog", show: ["backlog", "all"] },
];
const SHOWS: { id: Show; label: string }[] = [
  { id: "active", label: "Active" },
  { id: "backlog", label: "Backlog" },
  { id: "all", label: "All" },
];

const NOTHING_NEEDS_YOU = "Nothing needs you. Forge brings tickets here when it stops on them, and pull requests once their checks pass.";
const EMPTY_WORK: Record<Show, string> = {
  active: "Nothing is running or queued. Add a ticket with the button above, or promote one from the backlog.",
  backlog: "The backlog is empty. Park work that's good but not for now, from Needs you or the queue, or add it with the button above.",
  all: "No open work. Add a ticket with the button above.",
};

const PHASE: Record<EpicPhase, string> = {
  waiting: "Waiting to be planned",
  planning: "Planning",
  plan_ready: "Plan ready for you",
  needs_you: "Needs you",
  building: "Building",
  pr_open: "Pull request open",
  landed: "Landed",
  closed: "Closed",
  backlog: "In the backlog",
};
/** An epic that's over: shown under Active only while it isn't. */
const epicOver = (e: EpicView) => e.phase === "landed" || e.phase === "closed" || e.phase === "backlog";

const KIND: Record<Item["kind"], string> = {
  needs_you: "needs you",
  pr: "PR open",
  running: "running",
  queued: "queued",
  backlog: "parked",
  done: "done",
  closed: "closed",
};

function Icon({ d, color = "currentColor", size = 16 }: { d: string; color?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={color} stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

/** "now", "4 min", "2 h", "3 d". */
function ago(iso: string, now = Date.now()): string {
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (min < 1) return "now";
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h`;
  return `${Math.floor(min / 1440)} d`;
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const money = (n: number) => `$${n.toFixed(2)}`;

const needsYou = (i: Item) => i.kind === "needs_you" || i.kind === "pr";

/** Whether a ticket matches a search: `#12` or `12` is that ticket, anything else is words in its title. */
function matches(i: { id: number; title: string }, q: string): boolean {
  const s = q.trim().toLowerCase();
  if (s === "") return true;
  const n = /^#?(\d+)$/.exec(s)?.[1];
  return n !== undefined ? i.id === Number(n) : i.title.toLowerCase().includes(s);
}

/** Needs you shows the newest first, so the oldest is at the bottom; queues run top to bottom; the backlog by priority. */
function sorted(items: Item[]): Item[] {
  const kind = items[0]?.kind;
  if (kind === "queued") return items.sort((a, c) => (a.position ?? 0) - (c.position ?? 0));
  if (kind === "backlog") return items.sort((a, c) => c.priority - a.priority || c.updated_at.localeCompare(a.updated_at));
  return items.sort((a, c) => c.updated_at.localeCompare(a.updated_at));
}

/** The Work list for a route: its project's open tickets that match, in groups, empty groups left out. */
function workGroups(b: Board, r: Route): { label: string; items: Item[] }[] {
  const mine = b.items.filter((i) => (r.project === null || i.project === r.project) && matches(i, r.q));
  return GROUPS.filter((g) => g.show.includes(r.show))
    .map((g) => ({ label: g.label, items: sorted(mine.filter((i) => g.kinds.includes(i.kind))) }))
    .filter((g) => g.items.length > 0);
}

function subline(i: Item): string {
  if (i.kind === "pr") return `${i.prs.filter((p) => p.state === "open").map((p) => `Pull request #${p.number}`).join(", ")} in ${i.project}`;
  if (i.type === "idea") return i.project === "" ? `#${i.id}, an idea` : `#${i.id}, an idea for ${i.project}`;
  if (i.type === "epic") return `#${i.id}, an epic in ${i.project}`;
  if (i.parent_id !== null) return `#${i.id} in ${i.project}, from epic #${i.parent_id}`;
  return `#${i.id} in ${i.project}`;
}

function timeOf(i: Item): string {
  if (i.kind === "queued" && i.waiting_for.length > 0) return `Waits on #${i.waiting_for[0]!.id}${i.waiting_for.length > 1 ? ` +${i.waiting_for.length - 1}` : ""}`;
  if (i.kind === "queued") return i.position === 1 ? "Next" : `#${i.position}`;
  if (i.kind === "backlog") return i.revisit_on ?? "";
  if (i.kind === "running" && i.run !== null) return ago(i.run.started_at);
  return ago(i.updated_at);
}

/** A finished ticket's line in History: how it ended, its PRs, and what it took. */
function historyLine(h: HistoryRow): string {
  const ended = h.outcome === "merged" ? `merged ${h.prs.map((p) => `#${p.number}`).join(", ")}` : h.outcome === "closed" ? (h.reason ?? "closed") : (h.reason ?? "done");
  const took = h.runs === 0 ? "" : ` · ${h.runs} ${h.runs === 1 ? "run" : "runs"}, ${h.minutes} min, ${money(h.spend_usd)}`;
  return `#${h.id} in ${h.project === "" ? "no project" : h.project} · ${ended}${took}`;
}

/** An epic's line: where it's at and how far along. */
function epicLine(e: EpicView): string {
  const n = e.children.length;
  const along = n === 0 ? "" : ` · ${e.finished} of ${n} finished${e.wave_now !== null && e.waves > 1 ? `, wave ${e.wave_now + 1} of ${e.waves}` : ""}`;
  return `#${e.id} in ${e.project}${along}`;
}

/** Text with each `#12` a link to that ticket. */
function Linked({ text }: { text: string }) {
  return <>{ticketRefs(text).map((p) => (typeof p === "string" ? p : <a href={ticketHref(p.id)}>#{p.id}</a>))}</>;
}

const spendPct = (i: Item) =>
  i.run !== null && i.run.spend_limit_usd !== null && i.run.spend_limit_usd > 0 ? Math.min(100, Math.round((i.run.spend_usd / i.run.spend_limit_usd) * 100)) : 0;

function App() {
  const [refused, setRefused] = useState<string | null>(null);
  const [b, setBoard] = useState<Board | null>(null);
  // Where the app is lives in the URL's hash, so reloading, Back and pasted links work.
  // The code viewer's links (#/code/…) are its own: they say where in the code it is.
  const [codeLink, setCodeLink] = useState<CodeLink | null>(() => parseCodeHash(location.hash));
  const [route, setRoute] = useState<Route>(() => {
    if (codeLink !== null) return { ...HOME, section: "code" };
    const r = parseHash(location.hash);
    return "ticket" in r ? HOME : r;
  });
  const here = useRef(route);
  here.current = route;
  // A link to one ticket (#/t/33), until Forge has worked out which view has it.
  const [jump, setJump] = useState<number | null>(() => {
    const r = parseHash(location.hash);
    return "ticket" in r ? r.ticket : null;
  });
  useEffect(() => {
    const read = () => {
      const l = parseCodeHash(location.hash);
      if (l !== null) {
        setCodeLink(l);
        setRoute((r) => ({ ...r, section: "code", project: null, pick: null }));
        return;
      }
      const r = parseHash(location.hash);
      if ("ticket" in r) setJump(r.ticket);
      else setRoute(r);
    };
    window.addEventListener("hashchange", read);
    window.addEventListener("popstate", read);
    return () => {
      window.removeEventListener("hashchange", read);
      window.removeEventListener("popstate", read);
    };
  }, []);
  /** Go somewhere: a new step in the browser's history, or in place (picking a row). */
  const go = useCallback((to: Partial<Route>, inPlace = false) => {
    const next = { ...here.current, ...to };
    const hash = toHash(next);
    if (inPlace) window.history.replaceState(null, "", hash);
    else if (location.hash !== hash) window.history.pushState(null, "", hash);
    here.current = next;
    setRoute(next);
  }, []);
  const view = route.section;
  const pick = route.pick;
  const setPick = (id: number | null) => go({ pick: id }, true);
  /** Open the code viewer at a link: a new step in the browser's history, or in place of this one. */
  const goCode = useCallback((l: CodeLink, replace = false) => {
    const href = codeHref(l);
    if (replace) window.history.replaceState(null, "", href);
    else if (location.hash !== href) window.history.pushState(null, "", href);
    setCodeLink(parseCodeHash(href));
    const next: Route = { ...here.current, section: "code", project: null, pick: null };
    here.current = next;
    setRoute(next);
  }, []);
  /** A ticket named somewhere else (the code viewer's blame, Usage): open it wherever it is. */
  const openTicket = (_project: string, id: number) => {
    location.hash = ticketHref(id);
  };
  const [tick, setTick] = useState(0);
  const [entry, setEntry] = useState(false);
  // ⌘K's box for going to a ticket, a project or a page.
  const [jumping, setJumping] = useState(false);
  const [newProject, setNewProject] = useState(false);
  // Focus mode is the default way through Needs you (Phase 4 task 4); the plain list is a click away.
  const [focusMode, setFocusMode] = useState(true);
  const [queue, setQueue] = useState<FocusQueue | null>(null);
  // Asked when a change needs signing in again (Phase 4 task 1); the API retries once signed in.
  const [asking, setAsking] = useState<{ why: string; done: (ok: boolean) => void } | null>(null);
  useEffect(() => api.onSignInNeeded((why) => new Promise<boolean>((resolve) => setAsking({ why, done: (ok) => (setAsking(null), resolve(ok)) }))), []);
  /** The decision on screen in focus mode, and since when: its review time once it's decided. */
  const shown = useRef<{ id: number; kind: DecisionKind; at: number } | null>(null);
  // The phone view (Phase 4 task 3): the same site in one column, a list or one item at a time.
  const phone = useMedia(PHONE);
  const [phoneOpen, setPhoneOpen] = useState(false);

  const load = useCallback(() => {
    api.board().then(
      (x) => {
        setBoard(x);
        setTick((n) => n + 1);
      },
      (e: unknown) => {
        if (e instanceof api.ApiError && e.status === 403) setRefused(e.message);
      },
    );
    api.focus().then(setQueue, () => {});
  }, []);

  useEffect(() => {
    api.me().then(load, (e: unknown) => setRefused(e instanceof Error ? e.message : String(e)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopWatching = api.watchEvents(() => {
      clearTimeout(timer);
      timer = setTimeout(load, 150);
    });
    // Reload now and then as well: times like "4 min" move on without events,
    // and a stream that dropped quietly would otherwise leave the lists stale.
    const every = setInterval(load, 15_000);
    // Back from GitHub (another tab, or the phone's browser): ask Forge to look there now, not at its next poll.
    const back = () => {
      if (document.visibilityState === "visible") api.refreshPrs().catch(() => {});
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => {
      stopWatching();
      clearInterval(every);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  }, [load]);

  // Epics and History come from their own requests, not the board.
  const [epicList, setEpicList] = useState<{ project: string | null; epics: EpicView[] } | null>(null);
  useEffect(() => {
    if (view !== "epics") return;
    let alive = true;
    api.epics(route.project).then((epics) => alive && setEpicList({ project: route.project, epics }), () => {});
    return () => {
      alive = false;
    };
  }, [view, route.project, tick]);
  const [hist, setHist] = useState<{ key: string; rows: HistoryRow[]; more: boolean } | null>(null);
  const histKey = `${route.project ?? ""}\n${route.q}`;
  useEffect(() => {
    if (view !== "history") return;
    let alive = true;
    api.history(route.project, route.q, 0).then((r) => alive && setHist({ key: histKey, ...r }), () => {});
    return () => {
      alive = false;
    };
  }, [view, histKey]);
  const moreHistory = () => {
    if (hist === null) return;
    void api.history(route.project, route.q, hist.rows.length).then((r) => setHist((h) => (h?.key === histKey ? { key: histKey, rows: [...h.rows, ...r.rows], more: r.more } : h)), () => {});
  };
  const epicsShown = (epicList?.project === route.project ? epicList.epics : null)?.filter((e) => (route.show === "all" || !epicOver(e)) && matches(e, route.q)) ?? null;
  const histShown = hist?.key === histKey ? hist : null;

  // A link to one ticket: open it where it lives. Open work in Work, an epic in Epics, finished work in History.
  useEffect(() => {
    if (jump === null || b === null) return;
    const land = (to: Partial<Route>) => {
      setJump(null);
      setPhoneOpen(true);
      go({ project: null, show: "active", q: "", ...to, pick: jump }, true);
    };
    const open = b.items.find((i) => i.id === jump);
    if (open?.type === "epic") return land({ section: "epics", show: "all" });
    if (open !== undefined) return land({ section: "work", show: open.kind === "backlog" ? "backlog" : "active" });
    api.ticket(jump).then(
      (d) => land(d.item.type === "epic" ? { section: "epics", show: "all" } : { section: "history" }),
      () => land({ section: "work" }),
    );
  }, [jump, b, go]);

  const focusing = view === "needs_you" && focusMode && queue !== null;
  const groups = useMemo(() => (b === null || view !== "work" ? [] : workGroups(b, route)), [b, view, route]);
  const list = useMemo(() => {
    if (b === null) return [];
    if (view === "work") return groups.flatMap((g) => g.items);
    if (view !== "needs_you") return [];
    if (!focusing) return sorted(b.items.filter(needsYou));
    // The queue's order: its decisions, then what's deferred.
    const byId = new Map(b.items.map((i) => [i.id, i]));
    return [...queue!.decisions.map((d) => d.id), ...queue!.later.map((l) => l.id)].map((id) => byId.get(id)).filter((i): i is Item => i !== undefined);
  }, [b, view, focusing, queue, groups]);
  const ids: number[] = view === "epics" ? (epicsShown ?? []).map((e) => e.id) : view === "history" ? (histShown?.rows ?? []).map((h) => h.id) : list.map((i) => i.id);

  // Keep a selection: the picked one if it's still in the list, else the first.
  const current = pick !== null && ids.includes(pick) ? pick : (ids[0] ?? null);

  // Review times: from when a decision is on screen in focus mode until it leaves the queue.
  const decision = focusing && typeof current === "number" ? (queue!.decisions.find((d) => d.id === current) ?? null) : null;
  useEffect(() => {
    if (decision !== null && shown.current?.id !== decision.id) shown.current = { id: decision.id, kind: decision.kind, at: Date.now() };
  }, [decision]);
  useEffect(() => {
    const s = shown.current;
    if (s === null || queue === null) return;
    if (!queue.decisions.some((d) => d.id === s.id) && !queue.later.some((l) => l.id === s.id)) {
      void api.reviewed(s.id, s.kind, Date.now() - s.at).catch(() => {});
      shown.current = null;
    }
  }, [queue]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setEntry(true);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setJumping(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (refused !== null) {
    return (
      <main class="notice">
        <h1>Forge didn't let you in</h1>
        <p>{refused}</p>
      </main>
    );
  }

  /** A place in the sidebar: its first page, nothing picked. The code viewer reopens where it was. */
  const choose = (section: Section, project: string | null = null) => {
    if (section === "code") goCode(codeLink ?? { project: project ?? b?.projects[0]?.name ?? "" });
    else go({ section, project, pick: null, show: "active", q: "" });
    setNewProject(false);
    setPhoneOpen(false);
  };
  /** Pick a row: on a phone, that opens it in place of the list. */
  const open = (id: number) => {
    setPick(id);
    setPhoneOpen(true);
  };
  const projectName = route.project;
  const isProject = projectName !== null && PROJECT_TABS.some((t) => t.id === view);
  const title = isProject ? projectName : labelOf(view);
  const n = ids.length;
  const plural = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const sub =
    b === null
      ? "Loading…"
      : view === "needs_you"
        ? focusing
          ? `${plural(queue!.decisions.length, "decision", "decisions")}, about ${queue!.total_min} min in all`
          : `${plural(n, "decision", "decisions")}, oldest at the bottom`
        : view === "work"
          ? groups.map((g) => `${g.items.length} ${g.label.toLowerCase()}`).join(" · ") || "Nothing here"
          : view === "epics"
            ? epicsShown === null
              ? "Loading…"
              : `${plural(epicsShown.length, "epic", "epics")}${route.show === "active" ? " in progress" : ""}, newest first`
            : view === "history"
              ? histShown === null
                ? "Loading…"
                : `${plural(histShown.rows.length, "ticket", "tickets")}${histShown.more ? " so far" : ""}, finished most recently first`
              : "Its repos, limits and what agents can do";
  const selected = current !== null && (view === "needs_you" || view === "work") ? (list.find((i) => i.id === current) ?? null) : null;
  const epic = view === "epics" && current !== null ? (epicsShown?.find((e) => e.id === current) ?? null) : null;
  const listed = view === "needs_you" || view === "work" || view === "epics" || view === "history" || view === "rules";
  const empty =
    view === "needs_you"
      ? NOTHING_NEEDS_YOU
      : route.q.trim() !== ""
        ? `Nothing matches “${route.q.trim()}”.`
        : view === "work"
          ? EMPTY_WORK[route.show]
          : view === "epics"
            ? route.show === "active"
              ? "No epic is in progress. An idea Forge places in a project, or a backlog item you promote, becomes an epic."
              : "No epics yet. An idea Forge places in a project, or a backlog item you promote, becomes an epic."
            : "Nothing has finished yet.";

  // On a phone, the list or the open item fills the screen, never both.
  const showDetail =
    phone && (view === "code" ? codeLink !== null && (codeLink.path !== undefined || codeLink.q !== undefined) : phoneOpen && (current !== null || view === "rules"));
  return (
    <div class={phone ? "window phone" : "window"}>
      {asking !== null && <SignInAgain why={asking.why} done={asking.done} openSettings={() => (asking.done(false), choose("settings"))} />}
      {jumping && <Jump board={b} close={() => setJumping(false)} />}
      {phone ? (
        <PhoneNav board={b} route={route} choose={choose} />
      ) : (
        <Sidebar
          board={b}
          reload={load}
          route={route}
          choose={choose}
          newProject={newProject}
          setNewProject={setNewProject}
          create={(name) => {
            choose("rules", name);
            setNewProject(false);
          }}
          jump={() => setJumping(true)}
        />
      )}
      <div class={phone ? (showDetail ? "panes detail-open" : "panes list-open") : "panes"}>
        {view === "code" ? (
          codeLink === null || codeLink.project === "" ? (
            <div class="detail-empty">Add a project to browse its code.</div>
          ) : (
            <CodeView
              link={codeLink}
              projects={b?.projects.map((p) => p.name) ?? []}
              phone={phone}
              go={goCode}
              opener={{ isOpen: (project, id) => b?.items.some((i) => i.id === id && i.project === project) ?? false, openTicket }}
            />
          )
        ) : view === "problems" ? (
          <Problems projects={b?.projects.map((p) => p.name) ?? []} reload={load} />
        ) : view === "settings" ? (
          <Settings reload={load} />
        ) : view === "schedules" ? (
          <Schedules projects={b?.projects.map((p) => p.name) ?? []} />
        ) : view === "usage" ? (
          <Usage
            projects={b?.projects.map((p) => p.name) ?? []}
            isOpen={(project, id) => b?.items.some((i) => i.id === id && i.project === project) ?? false}
            openTicket={openTicket}
          />
        ) : listed ? (
          <>
        <section class="list" aria-label={title}>
          <header class="list-head">
            <div class="list-titles">
              <h1>{title}</h1>
              <span class="sub">{sub}</span>
            </div>
            {view === "needs_you" && (
              <button type="button" class="link-button" title={focusMode ? "Newest first, as a plain list" : "One decision at a time, in the order that unblocks most"} onClick={() => setFocusMode(!focusMode)}>
                {focusMode ? "List" : "Focus"}
              </button>
            )}
            <button type="button" class="icon-button hov" aria-expanded={entry} aria-label="New ticket" title="New ticket (⌘N)" onClick={() => setEntry(!entry)}>
              <Icon d={ICONS.compose} size={17} />
            </button>
          </header>
          {isProject && (
            <nav class="tabs" aria-label={`${projectName} pages`}>
              {PROJECT_TABS.map((t) => (
                <a href={toHash({ ...HOME, section: t.id, project: projectName })} aria-current={view === t.id ? "page" : undefined}>
                  {t.label}
                </a>
              ))}
            </nav>
          )}
          {(view === "work" || view === "epics" || view === "history") && (
            <div class="filters">
              {view !== "history" &&
                SHOWS.filter((s) => view === "work" || s.id !== "backlog").map((s) => (
                  <button type="button" class="chip" aria-pressed={route.show === s.id} onClick={() => go({ show: s.id, pick: null }, true)}>
                    {s.label}
                  </button>
                ))}
              <Search key={`${view}\n${projectName ?? ""}`} q={route.q} set={(q) => go({ q, pick: null }, true)} />
            </div>
          )}
          {entry && b !== null && (
            <QuickEntry
              projects={b.projects.map((p) => p.name)}
              initial={projectName}
              close={() => setEntry(false)}
              added={(id) => {
                setEntry(false);
                load();
                if (view === "work") setPick(id);
              }}
            />
          )}
          {view === "needs_you" && <SummaryCard tick={tick} />}
          {(view === "work" || view === "needs_you") && b?.machine.epics_held != null && <p class="held-note">{b.machine.epics_held}</p>}
          <div class="rows">
            {view === "rules" && b !== null && projectName !== null && <ProjectCounts board={b} project={projectName} />}
            {view === "work" &&
              groups.map((g) => (
                <>
                  <div class="group-head">
                    {g.label} <span class="dim">{g.items.length}</span>
                  </div>
                  {g.items.map((i) => (
                    <Row
                      key={i.id}
                      on={i.id === current}
                      next={false}
                      onClick={() => open(i.id)}
                      title={i.title}
                      time={timeOf(i)}
                      sub={projectName === null ? subline(i) : subline(i).replace(` in ${projectName}`, "")}
                      {...(i.kind === "needs_you" && i.reason !== null && { preview: i.reason })}
                      {...(i.kind === "running" && { running: true, pct: spendPct(i) })}
                    />
                  ))}
                </>
              ))}
            {view === "epics" &&
              (epicsShown ?? []).map((e, k, all) => (
                <Row
                  key={e.id}
                  on={e.id === current}
                  next={all[k + 1]?.id === current}
                  onClick={() => open(e.id)}
                  title={e.title}
                  time={PHASE[e.phase]}
                  sub={epicLine(e)}
                  {...(e.children.length > 0 && { pct: Math.round((e.finished / e.children.length) * 100) })}
                />
              ))}
            {view === "history" && (
              <>
                {(histShown?.rows ?? []).map((h, k, all) => (
                  <Row key={h.id} on={h.id === current} next={all[k + 1]?.id === current} onClick={() => open(h.id)} title={h.title} time={ago(h.finished_at)} sub={historyLine(h)} />
                ))}
                {histShown?.more === true && (
                  <button type="button" class="link-button more" onClick={moreHistory}>
                    Show more
                  </button>
                )}
              </>
            )}
            {view === "needs_you" && focusing
              ? list.map((i, k) => {
                  const d = queue!.decisions.find((x) => x.id === i.id);
                  const later = queue!.later.find((x) => x.id === i.id);
                  const prev = list[k - 1];
                  const head = d !== undefined ? (queue!.decisions.find((x) => x.id === prev?.id)?.group === d.group ? null : d.group) : prev === undefined || queue!.later.every((x) => x.id !== prev.id) ? "Later" : null;
                  return (
                    <>
                      {head !== null && <div class="group-head">{head}</div>}
                      <Row
                        key={i.id}
                        on={i.id === current}
                        next={list[k + 1]?.id === current}
                        onClick={() => open(i.id)}
                        title={i.title}
                        time={d !== undefined ? `${d.estimate_min} min` : (later?.until ?? "")}
                        sub={d !== undefined ? d.why : `${later?.reason ?? ""}`}
                      />
                    </>
                  );
                })
              : view === "needs_you" &&
                list.map((i, k) => (
                  <Row
                    key={i.id}
                    on={i.id === current}
                    next={list[k + 1]?.id === current}
                    onClick={() => open(i.id)}
                    title={i.title}
                    time={timeOf(i)}
                    sub={subline(i)}
                    {...(i.kind === "needs_you" && i.reason !== null && { preview: i.reason })}
                  />
                ))}
            {b !== null && n === 0 && view !== "rules" && (view === "needs_you" || view === "work" || (view === "epics" ? epicsShown !== null : histShown !== null)) && <p class="empty">{empty}</p>}
          </div>
        </section>
        <section class="detail" aria-label="Detail">
          {phone && (
            <button type="button" class="phone-back" onClick={() => setPhoneOpen(false)}>
              ‹ {title}
            </button>
          )}
          {view === "rules" && projectName !== null ? (
            <Rules key={projectName} name={projectName} reload={load} control={b?.machine.control ?? "local"} openCode={() => goCode({ project: projectName })} />
          ) : epic !== null ? (
            <TicketPane key={epic.id} id={epic.id} board={b} tick={tick} reload={load} extra={<EpicProgress e={epic} />} />
          ) : view === "history" && current !== null ? (
            <TicketPane key={current} id={current} board={b} tick={tick} reload={load} />
          ) : selected !== null ? (
            <>
              {decision !== null && (
                <FocusBar
                  d={decision}
                  place={queue!.decisions.indexOf(decision) + 1}
                  count={queue!.decisions.length}
                  totalMin={queue!.total_min}
                  next={() => setPick(queue!.decisions[(queue!.decisions.indexOf(decision) + 1) % queue!.decisions.length]!.id)}
                  reload={load}
                />
              )}
              <Detail key={selected.id} item={selected} tick={tick} reload={load} />
            </>
          ) : (
            <div class="detail-empty">{b === null ? "" : "Nothing selected"}</div>
          )}
        </section>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** Tomorrow, as YYYY-MM-DD in local time. */
function tomorrow(): string {
  const d = new Date(Date.now() + 24 * 3600_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Above a decision in focus mode: its place and why, the time left, Next and Defer. */
function FocusBar(p: { d: Decision; place: number; count: number; totalMin: number; next: () => void; reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [until, setUntil] = useState(tomorrow());
  const [reason, setReason] = useState("");
  const [error, busy, act] = useAction(() => {
    setOpen(false);
    setReason("");
    p.reload();
  });
  const left = 2 - p.d.deferred;
  return (
    <div class="focus-bar">
      <div class="focus-line">
        <span>
          <strong>
            {p.place} of {p.count}
          </strong>{" "}
          <span class="dim">
            · about {p.totalMin} min in all · {p.d.group}
          </span>
        </span>
        <span class="focus-actions">
          <button type="button" class="btn" disabled={busy || left <= 0} title={left <= 0 ? "Deferred twice already: decide it or drop it" : `Put it off to a later day (${left} left)`} onClick={() => setOpen(!open)}>
            Defer
          </button>
          <button type="button" class="btn" disabled={p.count < 2} title="The next decision; this one stays where it is" onClick={p.next}>
            Next
          </button>
        </span>
      </div>
      <p class="dim focus-why">Here because: {p.d.why}</p>
      {open && (
        <form
          class="focus-defer"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => api.defer(p.d.id, until, reason));
          }}
        >
          <input type="date" aria-label="Until" value={until} min={tomorrow()} onInput={(e) => setUntil((e.target as HTMLInputElement).value)} />
          <input aria-label="Why it can wait" placeholder="Why it can wait" value={reason} onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
          <button type="submit" class="btn primary" disabled={busy || reason.trim() === ""}>
            Defer
          </button>
        </form>
      )}
      {error !== null && <p class="error">{error}</p>}
    </div>
  );
}

/** The passphrase prompt, for a change that raises a limit or loosens a permission. */
function SignInAgain(p: { why: string; done: (ok: boolean) => void; openSettings: () => void }) {
  const [pass, setPass] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const noPassphrase = error?.includes("set a passphrase first") === true;
  return (
    <div class="modal-back" role="presentation">
      <form
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sign-in-title"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          api.signIn(pass).then(
            () => p.done(true),
            (x: unknown) => {
              setBusy(false);
              setError((x as Error).message);
            },
          );
        }}
      >
        <h2 id="sign-in-title">Sign in again</h2>
        <p class="dim">{p.why.replace(/ needs you to sign in again$/, "")} needs your passphrase: Forge asks for it before raising a limit or loosening a permission. Signing in lasts five minutes.</p>
        <input type="password" autocomplete="current-password" aria-label="Passphrase" placeholder="Passphrase" value={pass} autoFocus onInput={(e) => setPass((e.target as HTMLInputElement).value)} />
        {error !== null && <p class="error">{error}</p>}
        <div class="modal-foot">
          {noPassphrase && (
            <button type="button" class="link-button" onClick={p.openSettings}>
              Set one in Settings → Access
            </button>
          )}
          <button type="button" class="btn" onClick={() => p.done(false)}>
            Cancel
          </button>
          <button type="submit" class="btn primary" disabled={busy || pass === ""}>
            Sign in
          </button>
        </div>
      </form>
    </div>
  );
}

/** Schedules (Phase 4 task 8): the owner's jobs, Forge's own, starters to add, and jobs agents suggested. */
function Schedules({ projects }: { projects: string[] }) {
  const [s, setS] = useState<api.SchedulesView | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [project, setProject] = useState(projects.find((p) => p !== "example") ?? projects[0] ?? "");
  const load = () => {
    api.schedules().then(setS, () => {});
  };
  useEffect(load, []);
  const [error, busy, act] = useAction(load);
  if (s === null) return <section class="settings" aria-label="Schedules" />;
  const local = s.control === "local";
  const have = new Set(s.jobs.map((j) => j.name));
  return (
    <section class="settings" aria-label="Schedules">
      <header class="settings-head">
        <h1>Schedules</h1>
      </header>
      <div class="settings-body">
        {error !== null && <p class="error">{error}</p>}
        {s.suggestions.length > 0 && (
          <div class="group">
            <h3>Suggested by agents, waiting for you</h3>
            <div class="group-box">
              {s.suggestions.map((g) => (
                <div class="job-row">
                  <div class="job-line">
                    <span class="job-text">
                      <strong>{g.name}</strong>
                      <span class="dim">{g.why}</span>
                    </span>
                    <button type="button" class="btn" onClick={() => setOpen(open === `s${g.id}` ? null : `s${g.id}`)}>
                      Show
                    </button>
                    <button type="button" class="btn primary" disabled={busy || !local} title={local ? "Add it to the control repo; it runs from then on" : `Commit it to ${s.control} instead`} onClick={() => act(() => api.decideSuggestion(g.id, true))}>
                      Approve
                    </button>
                    <button type="button" class="btn" disabled={busy} onClick={() => act(() => api.decideSuggestion(g.id, false))}>
                      Reject
                    </button>
                  </div>
                  {open === `s${g.id}` && (
                    <pre class="log">
                      {g.yaml}
                      {"\n"}
                      {g.prompt}
                    </pre>
                  )}
                </div>
              ))}
            </div>
            <span class="group-foot">A suggested job never runs until you approve it.{suggestedFoot(s.suggestions)}</span>
          </div>
        )}
        <div class="group">
          <h3>Jobs</h3>
          <div class="group-box">
            {s.jobs.length === 0 && (
              <div class="group-row">
                <span class="dim">No jobs yet. Add a starter job below, or write jobs/&lt;name&gt;.yaml in the control repo.</span>
              </div>
            )}
            {s.jobs.map((j) => {
              const last = j.history[0];
              return (
                <div class="job-row">
                  <div class="job-line">
                    <span class="job-text">
                      <strong>{j.name}</strong>
                      <span class="dim">
                        {j.project} · {j.when}
                        {j.paused ? " · paused" : j.next_run !== null ? ` · next ${dayAndTime(j.next_run)}` : ""}
                      </span>
                      <span class="dim">
                        {last === undefined ? "Hasn't run yet" : `Last: #${last.ticket} ${last.state}${last.reason !== null ? `, ${last.reason}` : ""}`} · ${j.month_usd.toFixed(2)} of ${j.budget_month_usd ?? 0} this month
                      </span>
                    </span>
                    <button type="button" class="btn" disabled={busy} onClick={() => act(() => api.jobAction(j.name, j.paused ? "resume" : "pause"))}>
                      {j.paused ? "Resume" : "Pause"}
                    </button>
                    <button type="button" class="btn" disabled={busy} title="Queue a run now" onClick={() => act(() => api.jobAction(j.name, "run"))}>
                      Run now
                    </button>
                    {j.history.length > 0 && (
                      <button type="button" class="btn" aria-expanded={open === j.name} onClick={() => setOpen(open === j.name ? null : j.name)}>
                        History
                      </button>
                    )}
                  </div>
                  {open === j.name && (
                    <ul class="job-history">
                      {j.history.map((h) => (
                        <li>
                          #{h.ticket} <span class="dim">{ago(h.at)}</span> {h.state}
                          {h.reason !== null ? `: ${h.reason}` : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
          {s.problems.length > 0 && <pre class="log">{s.problems.join("\n")}</pre>}
        </div>
        <div class="group">
          <h3>Starter jobs</h3>
          <div class="group-box">
            {s.starters.map((st) => (
              <div class="job-row">
                <div class="job-line">
                  <span class="job-text">
                    <strong>{st.title}</strong>
                    <span class="dim">{st.about}</span>
                  </span>
                  <button type="button" class="btn" disabled={busy || have.has(st.name) || !local || project === ""} title={!local ? `Commit it to ${s.control} instead` : have.has(st.name) ? "Already added" : `Add it for ${project}`} onClick={() => act(() => api.addStarter(st.name, project))}>
                    {have.has(st.name) ? "Added" : "Add"}
                  </button>
                </div>
              </div>
            ))}
          </div>
          <span class="group-foot">
            Added for{" "}
            <select aria-label="Project for starter jobs" value={project} onChange={(e) => setProject((e.target as HTMLSelectElement).value)}>
              {projects.map((p) => (
                <option value={p}>{p}</option>
              ))}
            </select>
            . Each is a job file and a prompt in the control repo; edit them there afterwards.
          </span>
        </div>
        <Group name="Forge's own" rows={s.builtIn.map((b) => [b.name, `${b.about} (${b.when})`] as [string, string])} />
      </div>
    </section>
  );
}

const suggestedFoot = (list: api.Suggestion[]) => (list.some((g) => /^access:\s*read-write\b/m.test(g.yaml)) ? " Approving one that changes code asks you to sign in again." : "");

/** A coming time as "Mon 14 Dec, 06:00". */
const dayAndTime = (iso: string) => new Date(iso).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });

type SettingsTab = "general" | "keys" | "access";

/** Settings (Phase 4 task 1): General, Keys and Access, built to docs/design/settings.dc.html. */
function Settings({ reload }: { reload: () => void }) {
  const [tab, setTab] = useState<SettingsTab>("general");
  const [s, setS] = useState<api.SettingsView | null>(null);
  const load = () => {
    api.settings().then(setS, () => {});
  };
  useEffect(load, []);
  const tabs: [SettingsTab, string][] = [
    ["general", "General"],
    ["keys", "Keys"],
    ["access", "Access"],
  ];
  return (
    <section class="settings" aria-label="Settings">
      <header class="settings-head">
        <h1>Settings</h1>
        <div role="tablist" aria-label="Settings" class="settings-tabs">
          {tabs.map(([id, label]) => (
            <button type="button" role="tab" aria-selected={tab === id} class={tab === id ? "on" : ""} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
      </header>
      <div class="settings-body">
        {s === null ? null : tab === "general" ? <General s={s} reload={() => (load(), reload())} /> : tab === "keys" ? <Keys s={s} reload={load} /> : <Access s={s} reload={load} />}
      </div>
    </section>
  );
}

function General({ s, reload }: { s: api.SettingsView; reload: () => void }) {
  const [error, busy, act] = useAction(reload);
  const n = s.machine.sandboxes;
  return (
    <>
      <div class="group">
        <h3>This machine</h3>
        <div class="group-box">
          <div class="group-row">
            <span>Name</span>
            <span class="dim">{s.machine.name}</span>
          </div>
          <div class="group-row">
            <span>Sandboxes at once</span>
            <span class="stepper">
              <button type="button" aria-label="Fewer sandboxes" disabled={busy || n <= 1} onClick={() => act(() => api.setSandboxes(n - 1))}>
                −
              </button>
              <span>{n}</span>
              <button type="button" aria-label="More sandboxes" title="Raising it asks you to sign in again" disabled={busy || n >= s.machine.max_sandboxes} onClick={() => act(() => api.setSandboxes(n + 1))}>
                +
              </button>
            </span>
          </div>
          <div class="group-row">
            <span>Sandbox</span>
            <span class="dim">Docker Sandboxes, one microVM per run</span>
          </div>
        </div>
        <span class="group-foot">Replaces config.yaml's sandboxes. Raising it asks you to sign in again.</span>
      </div>
      <ReviewBudget s={s} reload={reload} />
      <div class="group-box settings-stop">
        <div>
          <strong>Stop all agents</strong>
          <p class="dim">Ends every sandbox and starts nothing new until you resume. The queue is kept.</p>
        </div>
        <button type="button" class="btn stop" disabled={busy} onClick={() => act(() => api.stopAll())}>
          Stop all
        </button>
      </div>
      {error !== null && <p class="error">{error}</p>}
    </>
  );
}

/** The daily review budget (Phase 4 task 5): past this many days of it waiting, new epics wait. */
function ReviewBudget({ s, reload }: { s: api.SettingsView; reload: () => void }) {
  const [minutes, setMinutes] = useState(s.review.minutes === null ? "" : String(s.review.minutes));
  const [days, setDays] = useState(String(s.review.days));
  const [error, busy, act] = useAction(reload);
  const save = () => act(() => api.setReviewBudget(minutes.trim() === "" ? null : Number(minutes), Number(days)));
  return (
    <div class="group">
      <h3>Your review time</h3>
      <form
        class="group-box"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div class="group-row">
          <span>Minutes a day for decisions</span>
          <input class="small-input" inputMode="numeric" aria-label="Minutes a day for decisions" placeholder="Off" value={minutes} onInput={(e) => setMinutes((e.target as HTMLInputElement).value)} />
        </div>
        <div class="group-row">
          <span>Days of waiting work before new epics wait</span>
          <input class="small-input" inputMode="numeric" aria-label="Days of waiting work allowed" value={days} onInput={(e) => setDays((e.target as HTMLInputElement).value)} />
        </div>
        <div class="group-row">
          <span />
          <button type="submit" class="btn" disabled={busy}>
            Save
          </button>
        </div>
      </form>
      {error !== null && <p class="error">{error}</p>}
      <span class="group-foot">When decisions waiting for you would take longer than this, Forge stops starting new epics and says why; running work carries on. Leave the minutes empty to turn it off.</span>
    </div>
  );
}

function Keys({ s, reload }: { s: api.SettingsView; reload: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [error, busy, act] = useAction(() => {
    setOpen(null);
    setValue("");
    reload();
  });
  return (
    <div class="group">
      <div class="group-box">
        {s.keys.map((k) => (
          <div class="key-row">
            <div class="key-line">
              <span class="key-badge" aria-hidden="true">
                {k.label.slice(0, 1)}
              </span>
              <span class="key-text">
                <strong>{k.label}</strong>
                <span class="dim">{k.use}</span>
              </span>
              <span class="dim key-tail">{k.set ? `•••• ${k.tail}` : "Not set"}</span>
              <button type="button" class="btn" aria-expanded={open === k.name} onClick={() => (setOpen(open === k.name ? null : k.name), setValue(""))}>
                {k.set ? "Replace" : "Add"}
              </button>
            </div>
            {open === k.name && (
              <form
                class="key-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  act(() => api.replaceKey(k.name, value));
                }}
              >
                {k.name.endsWith(".pem") ? (
                  <textarea aria-label={`New ${k.label} key`} rows={4} class="mono-input" placeholder="Paste the whole .pem file" value={value} onInput={(e) => setValue((e.target as HTMLTextAreaElement).value)} />
                ) : (
                  <input type="password" autocomplete="off" aria-label={`New ${k.label} key`} placeholder="Paste the new key" value={value} onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
                )}
                <button type="submit" class="btn primary" disabled={busy || value.trim() === ""}>
                  Save
                </button>
              </form>
            )}
          </div>
        ))}
      </div>
      {error !== null && <p class="error">{error}</p>}
      <span class="group-foot">Saved keys are never shown again: Forge only says whether one is set and its last four characters. They stay in secrets/, readable only by Forge's user, and never reach a sandbox. Replacing one asks you to sign in again.</span>
    </div>
  );
}

function Access({ s, reload }: { s: api.SettingsView; reload: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, busy, act] = useAction(() => {
    setCurrent("");
    setNext("");
    reload();
  });
  const until = s.access.signed_in_until;
  return (
    <>
      <Group
        name="Who can use Forge"
        rows={[
          ["Reachable from", "Your tailnet only"],
          ["Sign in with", "Tailscale"],
          ["Ask to sign in again before", "Raising limits or loosening permissions"],
          ["Agents", "Can't open this app or change settings"],
        ]}
      />
      <div class="group">
        <h3>Passphrase</h3>
        <form
          class="group-box passphrase"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => api.setPassphrase(next, s.access.passphrase_set ? current : undefined));
          }}
        >
          {s.access.passphrase_set && <input type="password" autocomplete="current-password" aria-label="Current passphrase" placeholder="Current passphrase" value={current} onInput={(e) => setCurrent((e.target as HTMLInputElement).value)} />}
          <input type="password" autocomplete="new-password" aria-label="New passphrase" placeholder="New passphrase, 10 characters or more" value={next} onInput={(e) => setNext((e.target as HTMLInputElement).value)} />
          <button type="submit" class="btn primary" disabled={busy || next.length < 10}>
            {s.access.passphrase_set ? "Change" : "Set"}
          </button>
        </form>
        <span class="group-foot">
          {s.access.passphrase_set ? (until !== null ? `You're signed in again until ${clock(until)}.` : "Asked for before raising a limit or loosening a permission.") : "Set one before raising a limit or loosening a permission: those ask for it. Forge keeps only a hash of it."}
        </span>
      </div>
      <GitHubAccount />
      {error !== null && <p class="error">{error}</p>}
    </>
  );
}

/**
 * Your own GitHub account (Phase 4 task 6), so an approval given in Forge is
 * yours and counts toward the repo's rules. GitHub's device flow: Forge shows
 * a code, you enter it at GitHub, and Forge asks until you have.
 */
function GitHubAccount() {
  const [u, setU] = useState<Awaited<ReturnType<typeof api.githubUser>> | null>(null);
  const [code, setCode] = useState<{ user_code: string; verification_uri: string; interval: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.githubUser().then(setU, (e: unknown) => setError((e as Error).message));
  useEffect(() => void load(), []);
  // While a code is showing, ask GitHub at the pace it allows.
  useEffect(() => {
    if (code === null) return;
    let alive = true;
    let wait = code.interval;
    const tick = () =>
      setTimeout(() => {
        if (!alive) return;
        api.githubPoll().then(
          (r) => {
            if (!alive) return;
            if (r.status === "pending") {
              wait = r.interval ?? wait;
              tick();
            } else {
              setCode(null);
              if (r.status !== "done") setError(r.message ?? "the sign-in didn't finish");
              void load();
            }
          },
          (e: unknown) => {
            setCode(null);
            setError((e as Error).message);
          },
        );
      }, wait * 1000);
    tick();
    return () => {
      alive = false;
    };
  }, [code]);
  if (u === null) return null;
  const start = () => {
    setError(null);
    api.githubStart().then((c) => setCode(c), (e: unknown) => setError((e as Error).message));
  };
  return (
    <div class="group">
      <h3>Your GitHub account</h3>
      <div class="group-box">
        {!u.available ? (
          <p class="dim">Set github_client_id in config.yaml to the GitHub App's client ID, turn on Enable Device Flow in the App's settings, and restart Forge.</p>
        ) : code !== null ? (
          <p>
            Enter <strong class="mono">{code.user_code}</strong> at{" "}
            <a href={code.verification_uri} target="_blank" rel="noreferrer">
              {code.verification_uri}
            </a>
            . This page carries on once you have.
          </p>
        ) : u.user !== null ? (
          <div class="key-line">
            <span>Connected as {u.user.login}</span>
            <button type="button" class="btn" onClick={() => void api.githubSignOut().then(load)}>
              Disconnect
            </button>
          </div>
        ) : (
          <div class="key-line">
            <span class="dim">Not connected</span>
            <button type="button" class="btn primary" onClick={start}>
              Connect
            </button>
          </div>
        )}
      </div>
      <span class="group-foot">Approvals you give in Forge are submitted as you, so they count toward the repo's rules. Forge uses it for nothing else.</span>
      {error !== null && <p class="error">{error}</p>}
    </div>
  );
}

const PROBLEM_STATUS: Record<ProblemStatus, string> = { open: "Open", watching: "Watching", resolved: "Resolved", wont_fix: "Won't fix" };

/** Problems (Phase 3, task 12): repeats grouped by signature, with the owner's "Note a problem". */
function Problems({ projects, reload }: { projects: string[]; reload: () => void }) {
  const [list, setList] = useState<Problem[] | null>(null);
  const [pick, setPick] = useState<number | null>(null);
  const [noting, setNoting] = useState(false);
  const load = () => {
    api.problems().then((r) => setList(r.problems), () => {});
    reload();
  };
  useEffect(load, []);
  const open = (list ?? []).filter((p) => p.status === "open").length;
  return (
    <>
      <section class="list" aria-label="Problems">
        <header class="list-head">
          <div class="list-titles">
            <h1>Problems</h1>
            <span class="sub">{list === null ? "Loading…" : `${open} open; a repeat counts up instead of piling up`}</span>
          </div>
          <button type="button" class="icon-button hov" aria-expanded={noting} aria-label="Note a problem" title="Note a problem" onClick={() => setNoting(!noting)}>
            <Icon d={ICONS.compose} size={17} />
          </button>
        </header>
        {noting && (
          <NoteProblem
            projects={projects}
            close={() => setNoting(false)}
            added={(id) => {
              setNoting(false);
              setPick(id);
              load();
            }}
          />
        )}
        <div class="rows">
          {(list ?? []).map((p, k) => (
            <Row
              key={p.id}
              on={p.id === pick}
              next={list?.[k + 1]?.id === pick}
              onClick={() => setPick(p.id)}
              title={p.title}
              time={ago(p.last_seen)}
              sub={`${PROBLEM_STATUS[p.status]}, seen ${p.count} ${p.count === 1 ? "time" : "times"}${p.project === "" ? "" : ` in ${p.project}`}`}
            />
          ))}
          {list !== null && list.length === 0 && <p class="empty">No problems yet. Failed checks, blockers, limits, rejections and conflicts land here, grouped so repeats count up.</p>}
        </div>
      </section>
      <section class="detail" aria-label="Detail">
        {pick === null ? <div class="detail-empty">Nothing selected</div> : <ProblemDetail key={pick} id={pick} changed={load} />}
      </section>
    </>
  );
}

/**
 * The `path:line` citations in an occurrence's detail, as links to the code
 * viewer at its run's head (or the default branch). The project's repos load
 * only when something is cited.
 */
function OccurrenceCites({ project, detail, heads, repos }: { project: string; detail: string; heads: Record<string, string>; repos: api.CodeRepo[] | null }) {
  if (project === "" || repos === null) return null;
  const names = repos.map((r) => r.name);
  const defaults = Object.fromEntries(repos.flatMap((r) => (r.default === null ? [] : [[r.name, r.default]])));
  const links = citations(detail).flatMap((c) => {
    const l = citationLink(project, c, names, heads, defaults);
    return l === null ? [] : [{ c, href: codeHref(l) }];
  });
  if (links.length === 0) return null;
  return (
    <p class="sub cites">
      Open in code viewer:{" "}
      {links.map(({ c, href }, i) => (
        <>
          {i > 0 && ", "}
          <a href={href}>{c.text}</a>
        </>
      ))}
    </p>
  );
}

function ProblemDetail({ id, changed }: { id: number; changed: () => void }) {
  const [d, setD] = useState<{ problem: Problem; occurrences: (Occurrence & { heads: Record<string, string> })[] } | null>(null);
  const [repos, setRepos] = useState<api.CodeRepo[] | null>(null);
  const cites = d !== null && d.problem.project !== "" && d.occurrences.some((o) => citations(o.detail).length > 0);
  useEffect(() => {
    if (cites && repos === null) api.codeRepos(d!.problem.project).then((r) => setRepos(r.repos), () => {});
  }, [cites, d?.problem.project]);
  const [why, setWhy] = useState("");
  const [error, busy, act] = useAction(() => {
    api.problem(id).then(setD, () => {});
    changed();
  });
  useEffect(() => {
    api.problem(id).then(setD, () => {});
  }, [id]);
  if (d === null) return <div class="detail-empty" />;
  const p = d.problem;
  const status = (s: ProblemStatus) => act(() => api.problemStatus(id, s, s === "wont_fix" ? why : null));
  return (
    <>
      <div class="toolbar">
        {p.status !== "resolved" && (
          <button type="button" class="btn primary" disabled={busy} title="Fixed; it reopens if it happens again" onClick={() => status("resolved")}>
            Resolved
          </button>
        )}
        {p.status !== "watching" && (
          <button type="button" class="btn" disabled={busy} onClick={() => status("watching")}>
            Keep watching
          </button>
        )}
        {p.status !== "open" && (
          <button type="button" class="btn" disabled={busy} onClick={() => status("open")}>
            Reopen
          </button>
        )}
        {p.status !== "wont_fix" && (
          <button type="button" class="btn" disabled={busy || why.trim() === ""} title="Needs a reason below" onClick={() => status("wont_fix")}>
            Won't fix
          </button>
        )}
      </div>
      {/* Padded like a ticket's page: without it a log's bleed (margin -12px) ran past the window's edge. */}
      <div class="detail-body">
      <h2>{p.title}</h2>
      <p class="sub">
        {PROBLEM_STATUS[p.status]}. Seen {p.count} {p.count === 1 ? "time" : "times"}, first {ago(p.first_seen)} ago, last {ago(p.last_seen)} ago.
        {p.note !== null && ` ${p.note}`}
      </p>
      {error !== null && <span class="field-problem">{error}</span>}
      <section class="block">
        <h3>When it happened</h3>
        {d.occurrences.map((o) => (
          <div class="occurrence">
            <p class="sub">
              {clock(o.at)} {o.at.slice(0, 10)}
              {o.ticket_id !== null && `, ticket #${o.ticket_id}`}
              {o.run_id !== null && `, run ${o.run_id}`}
            </p>
            {o.detail.trim() !== "" && <pre class="log">{o.detail}</pre>}
            <OccurrenceCites project={p.project} detail={o.detail} heads={o.heads} repos={repos} />
          </div>
        ))}
      </section>
      {p.status !== "wont_fix" && (
        <div class="note-box">
          <label for="why">Why it won't be fixed</label>
          <textarea id="why" rows={2} value={why} onInput={(e) => setWhy((e.target as HTMLTextAreaElement).value)} />
        </div>
      )}
      </div>
    </>
  );
}

function NoteProblem(p: { projects: string[]; close: () => void; added: (id: number) => void }) {
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [project, setProject] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = () =>
    api.noteProblem(project, title, detail).then(
      (r) => p.added(r.problem.id),
      (e: unknown) => setError((e as Error).message),
    );
  return (
    <form
      class="entry"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <input aria-label="What's wrong" placeholder="What's wrong, in a line" value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
      <textarea aria-label="Detail" rows={3} placeholder="Anything that helps: when, where, what you saw" value={detail} onInput={(e) => setDetail((e.target as HTMLTextAreaElement).value)} />
      {error !== null && <span class="field-problem">{error}</span>}
      <div class="entry-foot">
        <select aria-label="Project" value={project} onChange={(e) => setProject((e.target as HTMLSelectElement).value)}>
          <option value="">No project</option>
          {p.projects.map((x) => (
            <option value={x}>{x}</option>
          ))}
        </select>
        <button type="button" class="btn" onClick={p.close}>
          Cancel
        </button>
        <button type="submit" class="btn primary" disabled={title.trim() === ""}>
          Note it
        </button>
      </div>
    </form>
  );
}

/** Where the phone view takes over: one column, no sidebar. */
const PHONE = "(max-width: 700px)";

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const change = () => setOn(mq.matches);
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, [query]);
  return on;
}

/**
 * The phone view's way around (Phase 4 task 3, docs/design/phone.dc.html):
 * Needs you and Running as a switch, everything else in a menu, and the
 * machine's line at the bottom. The same site, not an app to install.
 */
/** How much work is moving: running and queued, the count beside Work. */
const inFlight = (b: Board | null) => b?.items.filter((i) => i.kind === "running" || i.kind === "queued").length ?? 0;

function PhoneNav(p: { board: Board | null; route: Route; choose: (s: Section, project?: string | null) => void }) {
  const b = p.board;
  const needs = b?.items.filter(needsYou).length ?? 0;
  const at = (s: Section, project: string | null = null) => p.route.section === s && p.route.project === project;
  // Each option's value names a place: a section, or a project's Work as "project:<name>".
  const others: [string, string][] = [
    ["epics", "Epics"],
    ["history", "History"],
    ["problems", "Problems"],
    ["usage", "Usage"],
    ["code", "Code"],
    ["schedules", "Schedules"],
    ["settings", "Settings"],
    ...(b?.projects ?? []).map((x): [string, string] => [`project:${x.name}`, `Project: ${x.name}`]),
  ];
  const value = p.route.project !== null ? `project:${p.route.project}` : others.some(([v]) => v === p.route.section) ? p.route.section : "";
  const seg = (s: Section, label: string) => (
    <button type="button" role="tab" aria-selected={at(s)} class={at(s) ? "on" : ""} onClick={() => p.choose(s)}>
      {label}
    </button>
  );
  return (
    <>
      <nav class="phone-nav" aria-label="Forge">
        <div role="tablist" class="phone-segs">
          {seg("needs_you", `Needs you ${needs}`)}
          {seg("work", `Work ${inFlight(b)}`)}
        </div>
        <select
          aria-label="More"
          value={value}
          onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value;
            if (v.startsWith("project:")) p.choose("work", v.slice("project:".length));
            else p.choose(v as Section);
          }}
        >
          <option value="" disabled>
            More…
          </option>
          {others.map(([v, label]) => (
            <option value={v}>{label}</option>
          ))}
        </select>
      </nav>
      {b !== null && (
        <footer class="phone-foot">
          {b.machine.name}, {b.machine.running} of {b.machine.sandboxes} busy{b.machine.paused !== null ? " · stopped" : ""}
        </footer>
      )}
    </>
  );
}

function Sidebar(p: {
  board: Board | null;
  reload: () => void;
  route: Route;
  choose: (s: Section, project?: string | null) => void;
  newProject: boolean;
  setNewProject: (on: boolean) => void;
  create: (name: string) => void;
  jump: () => void;
}) {
  const b = p.board;
  const counts: Partial<Record<Section, number>> = { needs_you: b?.items.filter(needsYou).length ?? 0, work: inFlight(b), problems: b?.problems_open ?? 0 };
  const busy = b === null ? 0 : b.machine.running;
  const [allError, busyAll, all] = useAction(p.reload);
  const total = b?.machine.sandboxes ?? 0;
  const group = (from: number, to: number) =>
    SECTIONS.slice(from, to).map((v) => {
      const c = counts[v.id] ?? 0;
      return (
        <button type="button" class="nav" aria-current={p.route.section === v.id && p.route.project === null ? "page" : undefined} onClick={() => p.choose(v.id)}>
          <Icon d={ICONS[v.id as keyof typeof ICONS]} color={v.id === "needs_you" && c > 0 ? "var(--accent-icon)" : "#B0B0B0"} />
          <span class="label">{v.label}</span>
          <span class={v.id === "needs_you" ? "count strong" : "count"}>{c > 0 ? c : ""}</span>
        </button>
      );
    });
  return (
    <nav class="sidebar" aria-label="Sidebar">
      <button type="button" class="nav go-to" onClick={p.jump} title="Go to a ticket, a project or a page (⌘K)">
        <span class="label">Go to…</span>
        <span class="count">⌘K</span>
      </button>
      <div class="nav-group">{group(0, 4)}</div>
      <div class="nav-group">{group(4, SECTIONS.length)}</div>
      <div class="nav-group">
        <span class="nav-heading">Projects</span>
        {(b?.projects ?? []).map((proj) => {
          const on = p.route.project === proj.name && PROJECT_TABS.some((t) => t.id === p.route.section);
          return (
            <button type="button" class="nav" aria-current={on ? "page" : undefined} onClick={() => p.choose("work", proj.name)} title={proj.problem ?? undefined}>
              <Icon d={ICONS.folder} color="#B0B0B0" />
              <span class="label">{proj.name}</span>
              <span class="count">{proj.problem !== null ? "invalid" : proj.paused !== null ? "paused" : proj.needs_you > 0 ? proj.needs_you : ""}</span>
            </button>
          );
        })}
        {p.newProject ? (
          <NewProject cancel={() => p.setNewProject(false)} create={p.create} taken={(b?.projects ?? []).map((x) => x.name)} />
        ) : (
          <button type="button" class="nav dim" onClick={() => p.setNewProject(true)}>
            <Icon d={ICONS.plus} />
            New project
          </button>
        )}
      </div>
      <div class="machine">
        <div class="machine-line">
          <span>{b?.machine.name ?? ""}</span>
          <span>
            {busy} of {total} sandboxes
          </span>
        </div>
        <div class="bar" aria-hidden="true">
          <div style={{ width: `${total > 0 ? (busy / total) * 100 : 0}%` }} />
        </div>
        {b?.machine.paused != null ? (
          <div class="paused">
            <span>Paused: {b.machine.paused.reason}</span>
            <button type="button" class="link-button" disabled={busyAll} onClick={() => all(() => api.resumeAll())}>
              Resume
            </button>
          </div>
        ) : (
          <button
            type="button"
            class="link-button stop"
            disabled={busyAll || b === null}
            title="Stop every sandbox now and start nothing new until you resume. Running tickets come back to Needs you."
            onClick={() => all(() => api.stopAll())}
          >
            Stop all agents
          </button>
        )}
        {allError !== null && <span class="field-problem">{allError}</span>}
      </div>
    </nav>
  );
}

function NewProject(p: { cancel: () => void; create: (name: string) => void; taken: string[] }) {
  const [name, setName] = useState("");
  const input = useFocus<HTMLInputElement>();
  const valid = /^[a-z0-9][a-z0-9-]{0,62}$/.test(name);
  const problem = name === "" ? null : !valid ? "Lowercase letters, digits and dashes" : p.taken.includes(name) ? "That project exists" : null;
  return (
    <form
      class="new-project"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && problem === null) p.create(name);
      }}
    >
      <input
        aria-label="New project name"
        placeholder="project-name"
        value={name}
        ref={input}
        onInput={(e) => setName((e.target as HTMLInputElement).value.trim())}
        onKeyDown={(e) => e.key === "Escape" && p.cancel()}
      />
      {problem !== null && <span class="field-problem">{problem}</span>}
    </form>
  );
}

/** Focuses the element once it's shown; `autoFocus` only works on page load. */
function useFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => ref.current?.focus(), []);
  return ref;
}

function Row(p: { on: boolean; next: boolean; onClick: () => void; title: string; time: string; sub: string; preview?: string; running?: boolean; pct?: number }) {
  return (
    <button type="button" class={`row${p.on ? " on" : " hov"}${p.on || p.next ? " no-line" : ""}`} aria-pressed={p.on} onClick={p.onClick}>
      <span class="row-top">
        {p.running === true && <span class="spin" aria-hidden="true" />}
        <span class="row-title">{p.title}</span>
        <span class="row-dim row-time">{p.time}</span>
      </span>
      <span class="row-dim">{p.sub}</span>
      {p.preview !== undefined && <span class="row-dim row-preview">{p.preview}</span>}
      {p.pct !== undefined && (
        <span class="row-bar">
          <span style={{ width: `${p.pct ?? 0}%` }} />
        </span>
      )}
    </button>
  );
}

/** The list's search box. It waits for a pause in typing before it searches. */
function Search({ q, set }: { q: string; set: (q: string) => void }) {
  const [text, setText] = useState(q);
  useEffect(() => {
    if (text === q) return;
    const t = setTimeout(() => set(text), 250);
    return () => clearTimeout(t);
  }, [text]);
  return (
    <input
      type="search"
      class="search"
      aria-label="Search by number or title"
      placeholder="#12 or words in the title"
      value={text}
      onInput={(e) => setText((e.target as HTMLInputElement).value)}
      onKeyDown={(e) => e.key === "Escape" && setText("")}
    />
  );
}

/**
 * ⌘K: go to a ticket by its number or title, open or finished, or to a
 * project or a page. Arrow keys move, Enter goes, Escape closes.
 */
function Jump({ board, close }: { board: Board | null; close: () => void }) {
  const [q, setQ] = useState("");
  const [finished, setFinished] = useState<HistoryRow[]>([]);
  const [at, setAt] = useState(0);
  useEffect(() => {
    setAt(0);
    if (q.trim() === "") return setFinished([]);
    let alive = true;
    const t = setTimeout(() => api.history(null, q, 0).then((r) => alive && setFinished(r.rows.slice(0, 8)), () => {}), 150);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q]);
  const s = q.trim().toLowerCase();
  const results: { label: string; hint: string; href: string }[] =
    s === ""
      ? []
      : [
          ...(board?.items ?? []).filter((i) => matches(i, q)).slice(0, 8).map((i) => ({ label: `#${i.id} ${i.title}`, hint: `${KIND[i.kind]}${i.project === "" ? "" : `, ${i.project}`}`, href: ticketHref(i.id) })),
          ...finished.map((h) => ({ label: `#${h.id} ${h.title}`, hint: `${h.outcome}, ${h.project}`, href: ticketHref(h.id) })),
          ...(board?.projects ?? []).filter((p) => p.name.includes(s)).map((p) => ({ label: p.name, hint: "project", href: toHash({ ...HOME, section: "work", project: p.name }) })),
          ...SECTIONS.filter((x) => x.label.toLowerCase().includes(s)).map((x) => ({ label: x.label, hint: "page", href: toHash({ ...HOME, section: x.id }) })),
        ];
  const go = (href: string) => {
    close();
    location.hash = href;
  };
  return (
    <div class="modal-back" role="presentation" onClick={(e) => e.target === e.currentTarget && close()}>
      <div class="modal jump" role="dialog" aria-modal="true" aria-label="Go to">
        <input
          ref={(el) => el?.focus()}
          aria-label="Go to a ticket, project or page"
          placeholder="#12, words in a title, a project or a page"
          value={q}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
            else if (e.key === "ArrowDown") setAt((n) => Math.min(n + 1, results.length - 1));
            else if (e.key === "ArrowUp") setAt((n) => Math.max(n - 1, 0));
            else if (e.key === "Enter" && results[at] !== undefined) go(results[at]!.href);
            else return;
            e.preventDefault();
          }}
        />
        {results.length > 0 && (
          <ul class="jump-results">
            {results.map((r, k) => (
              <li>
                <a href={r.href} class={k === at ? "on" : ""} onClick={close}>
                  <span class="jump-label">{r.label}</span> <span class="dim">{r.hint}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
        {s !== "" && results.length === 0 && <p class="dim">Nothing matches.</p>}
      </div>
    </div>
  );
}

/** A project's work at a glance, beside its rules: each count opens that part of Work. */
function ProjectCounts({ board, project }: { board: Board; project: string }) {
  const mine = board.items.filter((i) => i.project === project);
  const line = (label: string, n: number, show: Show) => (
    <li>
      <a href={toHash({ ...HOME, section: "work", project, show })}>
        {n} {label}
      </a>
    </li>
  );
  return (
    <ul class="counts">
      {line("need you", mine.filter(needsYou).length, "active")}
      {line("running", mine.filter((i) => i.kind === "running").length, "active")}
      {line("queued", mine.filter((i) => i.kind === "queued").length, "active")}
      {line("in the backlog", mine.filter((i) => i.kind === "backlog").length, "backlog")}
    </ul>
  );
}

/** Any ticket's page: from the board while it's open, fetched once it's finished. */
function TicketPane(p: { id: number; board: Board | null; tick: number; reload: () => void; extra?: ComponentChildren }) {
  const onBoard = p.board?.items.find((i) => i.id === p.id) ?? null;
  const [fetched, setFetched] = useState<Item | null>(null);
  useEffect(() => {
    if (onBoard !== null) return;
    let alive = true;
    api.ticket(p.id).then((d) => alive && setFetched(d.item), () => {});
    return () => {
      alive = false;
    };
  }, [p.id, onBoard === null, p.tick]);
  const item = onBoard ?? (fetched?.id === p.id ? fetched : null);
  if (item === null) return <div class="detail-empty">Loading…</div>;
  return <Detail key={item.id} item={item} tick={p.tick} reload={p.reload} extra={p.extra} />;
}

/** An epic's tickets wave by wave, each with where it is, and what the epic has spent. */
function EpicProgress({ e }: { e: EpicView }) {
  const waves = Array.from({ length: e.waves }, (_, w) => e.children.filter((c) => c.wave === w));
  return (
    <section class="block">
      <h3>
        {PHASE[e.phase]}
        {e.children.length > 0 && `: ${e.finished} of ${e.children.length} finished`}
        {e.wave_now !== null && e.waves > 1 && `, in wave ${e.wave_now + 1} of ${e.waves}`}
      </h3>
      <p class="sub">
        Spent {money(e.spend_usd)}
        {e.spend_limit_usd !== null && ` of its ${money(e.spend_limit_usd)} limit`}, planning and tickets together.
        {e.parent_id !== null && (
          <>
            {" "}
            Part of <a href={ticketHref(e.parent_id)}>#{e.parent_id}</a>.
          </>
        )}
      </p>
      {e.children.length > 0 && (
        <ol class="waves">
          {waves.map((w, i) => (
            <li>
              <span class="dim">{e.waves > 1 ? `Wave ${i + 1}` : "Tickets"}</span>
              <ul>
                {w.map((c) => (
                  <li>
                    <a href={ticketHref(c.id)}>#{c.id}</a> {c.title} <span class={`state ${c.kind}`}>{KIND[c.kind]}</span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      )}
      {e.prs.length > 0 && (
        <ul class="links">
          {e.prs.map((pr) => (
            <li>
              <a href={pr.url} target="_blank" rel="noreferrer">
                {pr.repo} #{pr.number}
              </a>{" "}
              <span class="dim">{pr.state}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A finished ticket: how it ended, its PRs, and what it was. */
function Finished({ item, d }: { item: Item; d: TicketDetail | null }) {
  return (
    <div class="stack">
      {d?.result != null && <p class="lead">{d.result.summary}</p>}
      {/* An approved epic's state is its progress, shown above. */}
      {!(item.type === "epic" && item.kind === "done") && (
        <section class="block">
          <h3>{item.kind === "closed" ? "Closed" : "Finished"}</h3>
          <p>
            <Linked text={item.reason ?? (item.kind === "closed" ? "Closed." : "Done.")} />
          </p>
        </section>
      )}
      {item.prs.length > 0 && (
        <ul class="links">
          {item.prs.map((pr) => (
            <li>
              <a href={pr.url} target="_blank" rel="noreferrer">
                {pr.repo} #{pr.number}
              </a>{" "}
              <span class="dim">{pr.state}</span>
            </li>
          ))}
        </ul>
      )}
      {(item.type === "idea" || item.type === "epic") && <IdeaSpec item={item} />}
      {item.plan !== null && <Plan item={item} />}
      {item.type !== "idea" && item.type !== "epic" && item.body.trim() !== "" && (
        <section class="block">
          <h3>What the agent read</h3>
          <p class="pre">{item.body}</p>
        </section>
      )}
    </div>
  );
}

/** The quick entry's project choice for an idea. Project names are never empty. */
const IDEA = "";

function QuickEntry(p: { projects: string[]; initial: string | null; close: () => void; added: (id: number, project: string) => void }) {
  const [project, setProject] = useState(p.initial !== null && p.projects.includes(p.initial) ? p.initial : (p.projects.find((x) => x !== "example") ?? p.projects[0] ?? ""));
  const [text, setText] = useState("");
  const [accept, setAccept] = useState("");
  // Empty: the ticket may not change CI. Text: it may, and this is why (Phase 4 task 17).
  const [ci, setCi] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useFocus<HTMLTextAreaElement>();
  const [title = "", ...rest] = text.split("\n");
  // No project chosen: an idea, which intake places in a project and specs.
  const idea = project === IDEA;
  // A ticket for an agent; an epic, which the planner splits into tickets; or not for now, into the backlog.
  const [as, setAs] = useState<"ticket" | "epic" | "backlog">("ticket");
  const kind = idea && as === "epic" ? "ticket" : as;
  const ticket = !idea && kind === "ticket";
  const later = kind === "backlog";
  const [after, setAfter] = useState("");
  const submit = () => {
    if (title.trim() === "" || busy) return;
    if (ticket && ci !== null && ci.trim() === "") return setError("Say why it may change CI, or untick it.");
    const deps = ticketList(after);
    if (ticket && deps === null) return setError("Starts after: ticket numbers only, like #31, #34");
    setBusy(true);
    (later
      ? api.addToBacklog(project, text)
      : idea
        ? api.addIdea(text)
        : kind === "epic"
          ? // Planned as a backlog item is: the planner reads its text and splits it into tickets for you to approve.
            api.addToBacklog(project, text).then((r) => api.promote(r.ticket.id).then(() => r))
          : api.addTicket({ project, title: title.trim(), body: rest.join("\n").trim(), accept: accept.trim(), ...(ci !== null && { ci: ci.trim() }), ...(deps !== null && deps.length > 0 && { after: deps }) })
    ).then(
      (r) => p.added(r.ticket.id, project),
      (e: unknown) => {
        setBusy(false);
        setError((e as Error).message);
      },
    );
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Escape") p.close();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
  };
  return (
    <form
      class="entry"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label class="sr-only" for="entry-text">
        New ticket
      </label>
      <textarea
        id="entry-text"
        rows={3}
        ref={box}
        placeholder={
          idea
            ? "An idea, in a sentence or a few. Forge picks the project and writes a spec for you to look at."
            : kind === "epic"
              ? "What should get built? The first line is the title; below it, what the planner reads to split it into tickets for you to approve."
              : "What should get built? The first line is the title; anything below is the detail the agent reads."
        }
        value={text}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={keys}
      />
      {ticket && (
        <input
          class="mono-input"
          aria-label="Acceptance command"
          placeholder="Acceptance command (optional), e.g. bun test feed"
          value={accept}
          onInput={(e) => setAccept((e.target as HTMLInputElement).value)}
          onKeyDown={keys}
        />
      )}
      {ticket && (
        <input
          aria-label="Starts after"
          placeholder="Starts after (optional): ticket numbers, e.g. #31, #34"
          value={after}
          onInput={(e) => setAfter((e.target as HTMLInputElement).value)}
          onKeyDown={keys}
        />
      )}
      {ticket && ci !== null && (
        <input
          aria-label="Why it may change CI"
          placeholder="Why it may change .github/workflows/ (its PR always waits for you)"
          value={ci}
          onInput={(e) => setCi((e.target as HTMLInputElement).value)}
          onKeyDown={keys}
        />
      )}
      {error !== null && <span class="field-problem">{error}</span>}
      <div class="entry-foot">
        <select aria-label="Project" value={project} onChange={(e) => setProject((e.target as HTMLSelectElement).value)}>
          {p.projects.map((x) => (
            <option value={x}>{x}</option>
          ))}
          <option value={IDEA}>An idea: Forge picks the project</option>
        </select>
        <select aria-label="Add as" value={kind} onChange={(e) => setAs((e.target as HTMLSelectElement).value as typeof as)}>
          <option value="ticket">{idea ? "Now" : "A ticket"}</option>
          {!idea && <option value="epic">An epic: Forge plans it</option>}
          <option value="backlog">The backlog, for later</option>
        </select>
        {ticket && (
          <label class="hint" title="Let this ticket change .github/workflows/; its PR always waits for you">
            <input type="checkbox" checked={ci !== null} onChange={(e) => setCi((e.target as HTMLInputElement).checked ? "" : null)} /> May change CI
          </label>
        )}
        <span class="hint">⌘↩ to add, Esc to cancel</span>
        <button type="submit" class="btn primary" disabled={title.trim() === "" || busy}>
          {later ? "Add to backlog" : idea ? "Add idea" : kind === "epic" ? "Plan it" : "Add ticket"}
        </button>
      </div>
    </form>
  );
}

function Toolbar({ children }: { children: ComponentChildren }) {
  return <div class="toolbar">{children}</div>;
}

function Meta({ rows }: { rows: [string, ComponentChildren][] }) {
  return (
    <dl class="meta">
      {rows.map(([k, v]) => (
        <>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </>
      ))}
    </dl>
  );
}

/** Runs an action, showing what went wrong if it fails. */
function useAction(done: () => void = () => {}): [string | null, boolean, (f: () => Promise<unknown>) => void] {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    f().then(
      () => {
        setBusy(false);
        done();
      },
      (e: unknown) => {
        setBusy(false);
        setError((e as Error).message);
      },
    );
  };
  return [error, busy, run];
}

/**
 * Asking first before an action that can't be undone (Phase 4 task 13): it
 * takes the toolbar's place until you confirm or cancel. No browser dialog;
 * Confirm has the focus, so Enter confirms and Escape cancels.
 */
function Confirm({ what, yes, no }: { what: string; yes: () => void; no: () => void }) {
  return (
    <div
      class="confirm"
      role="alertdialog"
      aria-label={what}
      onKeyDown={(e) => {
        if (e.key === "Escape") no();
      }}
    >
      <span>{what}</span>
      <button type="button" class="btn primary" ref={(el) => el?.focus()} onClick={yes}>
        Confirm
      </button>
      <button type="button" class="btn" onClick={no}>
        Cancel
      </button>
    </div>
  );
}

function Detail({ item, tick, reload, extra }: { item: Item; tick: number; reload: () => void; extra?: ComponentChildren }) {
  const [d, setDetail] = useState<TicketDetail | null>(null);
  // An action that can't be undone waits here for Confirm.
  const [confirming, setConfirming] = useState<{ what: string; run: () => void } | null>(null);
  const ask = (what: string, run: () => void) => setConfirming({ what, run });
  // The name for a new project's repo, while you're choosing it.
  const [naming, setNaming] = useState<string | null>(null);
  // Editing a queued ticket, in place of what it shows.
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    setConfirming(null);
    setNaming(null);
    setEditing(false);
  }, [item.id]);
  useEffect(() => {
    api.ticket(item.id).then(setDetail, () => {});
  }, [item.id, item.updated_at, item.state, tick]);
  const [error, busy, act] = useAction(reload);
  const [note, setNote] = useState("");
  // The review of a PR (Phase 4 task 6): line comments, the heads shown, and whether you can approve as yourself.
  // Your comments not sent yet live on the server, so a reload or another device finds them.
  const [comments, setComments] = useState<api.Draft[]>([]);
  const [heads, setHeads] = useState<Record<string, string>>({});
  const [gh, setGh] = useState<{ available: boolean; login: string | null } | null>(null);
  const loadDrafts = () => void api.drafts(item.id).then(setComments, () => {});
  useEffect(() => {
    setComments([]);
    setNote("");
    if (item.kind === "pr") loadDrafts();
  }, [item.id, item.kind]);
  useEffect(() => {
    if (item.kind === "pr") api.githubUser().then((u) => setGh({ available: u.available, login: u.user?.login ?? null }), () => setGh(null));
  }, [item.kind]);
  // Whether Merge is on: asked again whenever the detail reloads (an approval, a check finishing).
  const [mergeable, setMergeable] = useState<{ ready: boolean; why: string } | null>(null);
  useEffect(() => {
    if (item.kind !== "pr") return;
    let alive = true;
    api.mergeReady(item.id).then(
      (r) => alive && setMergeable(r),
      (e: unknown) => alive && setMergeable({ ready: false, why: (e as Error).message }),
    );
    return () => {
      alive = false;
    };
  }, [item.id, item.kind, d]);
  const cm = {
    comments,
    add: (c: api.LineComment) => act(() => api.addDraft(item.id, c).then((d) => setComments((cs) => [...cs, d]))),
    remove: (c: api.Draft) => act(() => api.removeDraft(item.id, c.id).then(() => setComments((cs) => cs.filter((x) => x.id !== c.id)))),
  };
  // The server sends the saved comments with the decision and clears what it sent; read back what's left either way.
  const decide = (action: "approve" | "send_back" | "reject") => act(() => api.review(item.id, action, note, heads).finally(loadDrafts));
  const canApprove = gh?.login != null;
  const approveWhy = gh === null ? "Checking your GitHub sign-in…" : !gh.available ? "Approving needs github_client_id in config.yaml, so Forge can sign you in to GitHub" : gh.login === null ? "Connect your GitHub account in Settings → Access first, so the approval counts as yours" : `Approve as ${gh.login} on GitHub (⇧A)`;
  const rejectPr = () => ask(`Reject #${item.id}? This closes its pull request and the ticket.`, () => decide("reject"));
  const rejectTicket = () => ask(`Reject #${item.id}? It's closed and won't be done.`, () => act(() => api.reject(item.id)));
  useEffect(() => {
    if (item.kind !== "pr") return;
    // Keyboard-first on the Mac: shift-A approves, shift-S sends back, shift-R rejects, when you aren't typing.
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (busy || confirming !== null || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || (t !== null && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"))) return;
      const k = e.key.toLowerCase();
      if (k === "a" && canApprove) decide("approve");
      else if (k === "s") decide("send_back");
      else if (k === "r") rejectPr();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  let actions: ComponentChildren = null;
  const step = stepOf(item);
  if (item.kind === "needs_you" && step !== null) {
    // The agent stopped for something only the owner can do; the answer goes to the next run.
    actions = (
      <>
        <button type="button" class="btn primary" disabled={busy || note.trim() === ""} title="Send what you pasted to the next run" onClick={() => act(() => api.answerStep(item.id, true, note))}>
          Done
        </button>
        <button type="button" class="btn" disabled={busy || note.trim() === ""} title="Tell the next run why you couldn't, so it finds another way" onClick={() => act(() => api.answerStep(item.id, false, note))}>
          Can't do
        </button>
        <button type="button" class="btn" disabled={busy} title="Close the ticket without doing it" onClick={rejectTicket}>
          Reject
        </button>
      </>
    );
  } else if (item.kind === "needs_you") {
    // An epic whose plan is waiting: approving it queues its tickets, or a split's epics.
    const approvable = item.type === "epic" && (item.plan !== null || item.split !== null);
    // An idea whose intake proposed a new project: Forge can make its repo (Phase 4 task 9).
    const proposed = item.type === "idea" && item.spec !== null ? (JSON.parse(item.spec) as Spec).new_project : null;
    actions = (
      <>
        {proposed !== null && (
          <button type="button" class="btn primary" disabled={busy} title="Make its repo from your template, with Forge's ruleset, and send the idea to planning" onClick={() => setNaming(proposed.name)}>
            Create project…
          </button>
        )}
        {approvable && (
          <button
            type="button"
            class="btn primary"
            disabled={busy}
            title={item.split !== null ? "Queue the epics; each is planned once the ones before it have merged, and its plan comes to you" : "Queue the plan's tickets; they run without asking you again"}
            onClick={() => act(() => api.approve(item.id))}
          >
            Approve
          </button>
        )}
        <button type="button" class={approvable || proposed !== null ? "btn" : "btn primary"} disabled={busy} title="Queue it again for a new agent, with your note" onClick={() => act(() => api.sendBack(item.id, note))}>
          Send back
        </button>
        <button type="button" class="btn" disabled={busy} title="Keep it for later, with your note as why it matters" onClick={() => act(() => api.park(item.id, note))}>
          Park
        </button>
        <button type="button" class="btn" disabled={busy} title="Close the ticket without doing it" onClick={rejectTicket}>
          Reject
        </button>
      </>
    );
  } else if (item.kind === "backlog") {
    actions = (
      <>
        <button
          type="button"
          class="btn primary"
          disabled={busy}
          title={item.project === "" ? "Send it to intake, which places it in a project" : "Send it to planning as an epic, with its notes"}
          onClick={() => act(() => api.promote(item.id))}
        >
          Promote
        </button>
        <button type="button" class="btn" disabled={busy} title="Close it; it won't be done" onClick={() => ask(`Drop "${item.title}"? It's closed and won't be done.`, () => act(() => api.drop(item.id)))}>
          Drop
        </button>
      </>
    );
  } else if (item.kind === "pr") {
    actions = (
      <>
        <button type="button" class="btn primary" disabled={busy || !canApprove} title={approveWhy} onClick={() => decide("approve")}>
          Approve
        </button>
        <button
          type="button"
          class="btn primary"
          disabled={busy || !canApprove || mergeable?.ready !== true}
          title={!canApprove ? approveWhy : (mergeable?.why ?? "Checking with GitHub…")}
          onClick={() => ask(`Merge #${item.id}'s pull request${item.prs.filter((p) => p.state === "open").length > 1 ? "s" : ""} into the default branch, as ${gh?.login ?? "you"}?`, () => act(() => api.merge(item.id)))}
        >
          Merge
        </button>
        <button
          type="button"
          class="btn"
          disabled={busy || item.type === "epic"}
          title={item.type === "epic" ? "An epic's PR holds its tickets' work: send back the ticket that needs changing" : "Post your comments and queue it for a new agent, which carries on from this PR (⇧S)"}
          onClick={() => decide("send_back")}
        >
          Send back{comments.length > 0 ? ` (${comments.length})` : ""}
        </button>
        <button type="button" class="btn" disabled={busy} title="Close the PR and the ticket without merging (⇧R)" onClick={rejectPr}>
          Reject
        </button>
        {item.prs
          .filter((p) => p.state === "open")
          .map((p) => (
            <a class="btn" href={p.url} target="_blank" rel="noreferrer">
              #{p.number} on GitHub
            </a>
          ))}
      </>
    );
  } else if (item.kind === "running") {
    actions = (
      <button type="button" class="btn stop" disabled={busy} title="Stop the agent's sandbox; the ticket comes back to Needs you" onClick={() => act(() => api.stop(item.id))}>
        Stop
      </button>
    );
  } else if (item.kind === "queued") {
    actions = (
      <>
        {item.type === "ticket" && (
          <button type="button" class="btn" disabled={busy || editing} title="Change its title, what the agent reads, its acceptance command, or what it starts after" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
        <button type="button" class="btn" disabled={busy || item.position === 1} onClick={() => act(() => api.runNext(item.id))}>
          Run next
        </button>
        <button type="button" class="btn" disabled={busy} title="Take it out of the queue and keep it in the backlog" onClick={() => act(() => api.park(item.id, ""))}>
          Park
        </button>
        <button type="button" class="btn" disabled={busy} title="Take it out of the queue for good" onClick={() => ask(`Remove #${item.id} from the queue? It's closed and won't be done.`, () => act(() => api.remove(item.id)))}>
          Remove
        </button>
      </>
    );
  }
  if (naming !== null) {
    actions = (
      <form
        class="confirm"
        onSubmit={(e) => {
          e.preventDefault();
          const name = naming;
          setNaming(null);
          act(() => api.createProject(item.id, name));
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") setNaming(null);
        }}
      >
        <label for="project-name">New repo and project</label>
        <input id="project-name" class="project-name" ref={(el) => el?.focus()} value={naming} onInput={(e) => setNaming((e.target as HTMLInputElement).value)} />
        <button type="submit" class="btn primary" disabled={!/^[a-z0-9][a-z0-9-]*$/.test(naming)}>
          Create
        </button>
        <button type="button" class="btn" onClick={() => setNaming(null)}>
          Cancel
        </button>
      </form>
    );
  }
  if (confirming !== null) {
    const c = confirming;
    actions = (
      <Confirm
        what={c.what}
        no={() => setConfirming(null)}
        yes={() => {
          setConfirming(null);
          c.run();
        }}
      />
    );
  }

  const meta: [string, ComponentChildren][] = [
    [item.type === "epic" ? "Epic" : item.type === "idea" ? "Idea" : "Ticket", `#${item.id}`],
    ["Project", item.project === "" ? "None yet" : item.project],
  ];
  if (item.parent_id !== null) meta.push([item.type === "epic" ? "Part of" : "Epic", <a href={ticketHref(item.parent_id)}>#{item.parent_id}</a>]);
  if (item.kind === "needs_you" || item.kind === "pr") meta.push(["Waiting", ago(item.updated_at)]);
  // An epic is done once its plan is approved, not when its work lands: Epics says where it is.
  if ((item.kind === "done" && item.type !== "epic") || item.kind === "closed") {
    const when = ago(item.updated_at);
    meta.push([item.kind === "closed" ? "Closed" : "Finished", when === "now" ? "Just now" : `${when} ago`]);
  }
  if (item.kind === "running" && item.run !== null) meta.push(["Started", clock(item.run.started_at)]);
  if (item.kind === "queued") meta.push(["Position", item.position === 1 ? "Next" : String(item.position)]);
  const others = (xs: TicketDetail["after"]) =>
    xs.map((x, i) => (
      <>
        {i > 0 && ", "}
        <a href={ticketHref(x.id)}>#{x.id}</a> <span class="dim">{x.state.replace("_", " ")}</span>
      </>
    ));
  if (d !== null && d.after.length > 0) meta.push(["After", others(d.after)]);
  if (d !== null && d.unblocks.length > 0) meta.push(["Unblocks", others(d.unblocks)]);

  return (
    <>
      {actions !== null && <Toolbar>{actions}</Toolbar>}
      <div class="detail-body">
        <h2>{item.title}</h2>
        <Meta rows={meta} />
        {error !== null && <p class="error">{error}</p>}
        {/* Said here, not only on hover, which a phone never shows. */}
        {item.kind === "pr" && gh !== null && !canApprove && <p class="error">Approve and Merge are off: {approveWhy}.</p>}
        {item.kind === "pr" && canApprove && mergeable !== null && !mergeable.ready && <p class="sub">Merge is off: {mergeable.why}.</p>}
        <div class="rule" />
        {extra !== undefined && <div class="extra">{extra}</div>}
        {d?.brief != null && (item.kind === "needs_you" || item.kind === "pr") && <BriefBlock b={d.brief} />}
        {item.kind === "needs_you" && <NeedsYou item={item} d={d} note={note} setNote={setNote} />}
        {item.kind === "pr" && <PullRequest item={item} d={d} cm={cm} onHeads={setHeads} note={note} setNote={setNote} />}
        {item.kind === "running" && <Running item={item} />}
        {item.kind === "queued" &&
          (editing ? (
            <EditQueued
              item={item}
              done={(saved) => {
                setEditing(false);
                if (saved) reload();
              }}
            />
          ) : (
            <Queued item={item} />
          ))}
        {item.kind === "backlog" && <BacklogItem item={item} reload={reload} />}
        {(item.kind === "done" || item.kind === "closed") && <Finished item={item} d={d} />}
        {d !== null && d.artifacts.length > 0 && <Artifacts list={d.artifacts} />}
        {d !== null && d.runs.length > 0 && <Runs runs={d.runs} />}
        {d !== null && <History d={d} />}
      </div>
    </>
  );
}

/** The owner's brief on a change (Phase 4 task 5), read before the diff, never instead of it. */
function BriefBlock({ b }: { b: NonNullable<TicketDetail["brief"]> }) {
  const parts: [string, string][] = [
    ["What changed", b.changed],
    ["What could break", b.risks],
    ["What to check", b.check],
    ["Recommendation", b.recommendation],
  ];
  return (
    <section class="block brief">
      <h3>Brief{b.by === "code_review" ? ", from the code review" : b.by === "epic" ? ", from its tickets" : ""}</h3>
      {parts.map(([k, v]) => (
        <p class="pre">
          <strong>{k}.</strong> {v}
        </p>
      ))}
    </section>
  );
}

/** The morning brief or evening summary you haven't read yet, at the top of Needs you. */
function SummaryCard({ tick }: { tick: number }) {
  const [s, setS] = useState<api.Summary | null>(null);
  useEffect(() => {
    api.summary().then((r) => setS(r.summary), () => {});
  }, [tick]);
  if (s === null) return null;
  return (
    <section class="summary-card" aria-label={s.kind === "morning" ? "Morning brief" : "Evening summary"}>
      <div class="summary-head">
        <strong>{s.kind === "morning" ? "Morning brief" : "Evening summary"}</strong>
        <span class="dim">{clock(s.at).slice(0, 5)}</span>
        <button type="button" class="link-button" onClick={() => void api.summarySeen(s.id).then(() => setS(null))}>
          Done
        </button>
      </div>
      {s.sections.map((sec) => (
        <div class="summary-section">
          <span class="dim">{sec.heading}</span>
          <ul>
            {sec.lines.map((l) => (
              <li>{l}</li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

/** What a ticket's agents published (Phase 4 task 7), each opened in Forge's own viewer. */
function Artifacts({ list }: { list: TicketDetail["artifacts"] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section class="block artifacts">
      <h3>Published by its agents</h3>
      <ul class="links">
        {list.map((a) => (
          <li>
            <button type="button" class="link-button" onClick={() => setOpen(a.id)}>
              {a.title}
            </button>{" "}
            <span class="dim">
              {a.type}
              {a.version > 1 ? `, version ${a.version}` : ""}
            </span>
          </li>
        ))}
      </ul>
      {open !== null && <ArtifactViewer id={open} close={() => setOpen(null)} />}
    </section>
  );
}

function ArtifactViewer({ id, close }: { id: number; close: () => void }) {
  const [shown, setShown] = useState(id);
  const [a, setA] = useState<api.ArtifactView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setA(null);
    api.artifact(shown).then(setA, (e: unknown) => setError((e as Error).message));
  }, [shown]);
  return (
    <div class="modal-back" role="presentation" onClick={(e) => e.target === e.currentTarget && close()}>
      <div class="modal artifact" role="dialog" aria-modal="true" aria-label={a?.artifact.title ?? "Artifact"}>
        <div class="artifact-head">
          <h2>{a?.artifact.title ?? "Loading…"}</h2>
          {a !== null && a.versions.length > 1 && (
            <select aria-label="Version" value={shown} onChange={(e) => setShown(Number((e.target as HTMLSelectElement).value))}>
              {a.versions.map((v) => (
                <option value={v.id}>
                  Version {v.version} · {ago(v.created_at)}
                </option>
              ))}
            </select>
          )}
          <button type="button" class="btn" onClick={close}>
            Close
          </button>
        </div>
        {error !== null && <p class="error">{error}</p>}
        {a !== null && (a.artifact.type === "quiz" ? <QuizForm id={a.artifact.id} project={a.artifact.project} quiz={a.view as api.QuizView} results={a.results} close={close} /> : <ReportView report={a.view as api.Report} />)}
      </div>
    </div>
  );
}

function QuizForm({ id, project, quiz, results, close }: { id: number; project: string; quiz: api.QuizView; results: api.ArtifactView["results"]; close: () => void }) {
  const [answers, setAnswers] = useState<Record<number, number>>({});
  const [graded, setGraded] = useState<api.QuizResult | null>(null);
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [error, busy, act] = useAction();
  const byId = graded === null ? null : new Map(graded.questions.map((q) => [q.id, q]));
  // A missed question's cites without a rev open at the default branch: load the repos once, only then.
  const needDefaults = graded !== null && project !== "" && quiz.questions.some((q) => byId?.get(q.id)?.correct === false && (q.cites ?? []).some((c) => c.rev === undefined));
  useEffect(() => {
    if (needDefaults) api.codeRepos(project).then((r) => setDefaults(Object.fromEntries(r.repos.flatMap((x) => (x.default === null ? [] : [[x.name, x.default]])))), () => {});
  }, [needDefaults, project]);
  return (
    <form
      class="quiz"
      onSubmit={(e) => {
        e.preventDefault();
        act(() => api.answerQuiz(id, answers).then(setGraded));
      }}
    >
      {quiz.questions.map((q, n) => {
        const r = byId?.get(q.id);
        return (
          <fieldset>
            <legend>
              {n + 1}. {q.prompt}
            </legend>
            {q.options.map((o) => (
              <label class={r === undefined ? "" : o.id === r.answer ? "right" : o.id === r.chosen ? "wrong" : ""}>
                <input type="radio" name={`q${q.id}`} disabled={graded !== null} checked={answers[q.id] === o.id} onChange={() => setAnswers({ ...answers, [q.id]: o.id })} /> {o.text}
              </label>
            ))}
            {r !== undefined && <p class="dim">{r.explanation}</p>}
            {r !== undefined && !r.correct && project !== "" && <Reread project={project} cites={q.cites ?? []} defaults={defaults} close={close} />}
          </fieldset>
        );
      })}
      {graded === null ? (
        <button type="submit" class="btn primary" disabled={busy || Object.keys(answers).length === 0}>
          Check answers
        </button>
      ) : (
        <p>
          <strong>
            {graded.score} of {graded.total} right.
          </strong>
        </p>
      )}
      {error !== null && <p class="error">{error}</p>}
      {results.length > 0 && graded === null && <p class="dim">Answered before: {results.map((r) => `${r.score}/${r.total} ${ago(r.created_at)}`).join(", ")}</p>}
    </form>
  );
}

/** A missed question's cites: each opens the code viewer with its lines highlighted. */
function Reread({ project, cites, defaults, close }: { project: string; cites: NonNullable<api.QuizView["questions"][number]["cites"]>; defaults: Record<string, string>; close: () => void }) {
  const links = cites.flatMap((c) => {
    const l = citeLink(project, c, defaults);
    return l === null ? [] : [{ href: codeHref(l), label: `${c.repo.split("/")[1]}/${c.path}${c.lines === undefined ? "" : `:${formatLines(c.lines)}`}` }];
  });
  if (links.length === 0) return null;
  return (
    <p class="sub cites">
      Reread these lines:{" "}
      {links.map(({ href, label }, i) => (
        <>
          {i > 0 && ", "}
          <a href={href} onClick={close}>
            {label}
          </a>
        </>
      ))}
    </p>
  );
}

function ReportView({ report }: { report: api.Report }) {
  return (
    <div class="report">
      {report.sections.map((s) => (
        <section>
          <h3>{s.heading}</h3>
          {s.text !== undefined && <p class="pre">{s.text}</p>}
          {s.table !== undefined && (
            <table>
              <thead>
                <tr>
                  {s.table.columns.map((c) => (
                    <th>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {s.table.rows.map((r) => (
                  <tr>
                    {r.map((c) => (
                      <td class={typeof c === "number" ? "num" : ""}>{c}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {s.chart !== undefined && <Chart chart={s.chart} />}
        </section>
      ))}
    </div>
  );
}

const SERIES = ["#4C9AFF", "#5FC27E", "#E6B450", "#C792EA", "#FF8E84", "#9A9A9A"];

/** A bar or line chart drawn by Forge, from the report's data alone. */
function Chart({ chart }: { chart: NonNullable<api.Report["sections"][number]["chart"]> }) {
  const w = 560;
  const h = 180;
  const pad = 24;
  const max = Math.max(1, ...chart.series.flatMap((s) => s.values));
  const step = (w - pad * 2) / chart.labels.length;
  const y = (v: number) => h - pad - (Math.max(0, v) / max) * (h - pad * 2);
  return (
    <figure class="chart">
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={chart.series.map((s) => s.name).join(", ")}>
        <line x1={pad} y1={h - pad} x2={w - pad} y2={h - pad} stroke="#444" />
        {chart.kind === "bar"
          ? chart.series.flatMap((s, si) =>
              s.values.map((v, i) => {
                const bw = (step * 0.8) / chart.series.length;
                return <rect x={pad + i * step + step * 0.1 + si * bw} y={y(v)} width={bw} height={h - pad - y(v)} fill={SERIES[si % SERIES.length]}><title>{`${chart.labels[i]}: ${v}`}</title></rect>;
              }),
            )
          : chart.series.map((s, si) => <polyline fill="none" stroke={SERIES[si % SERIES.length]} stroke-width="2" points={s.values.map((v, i) => `${pad + i * step + step / 2},${y(v)}`).join(" ")} />)}
        {chart.labels.map((l, i) => (
          <text x={pad + i * step + step / 2} y={h - 6} text-anchor="middle" font-size="10" fill="#9a9a9a">
            {l}
          </text>
        ))}
      </svg>
      {chart.series.length > 1 && (
        <figcaption class="dim">
          {chart.series.map((s, si) => (
            <span style={{ color: SERIES[si % SERIES.length] }}>{s.name} </span>
          ))}
        </figcaption>
      )}
    </figure>
  );
}

function Checks({ checks }: { checks: CheckResult[] }) {
  if (checks.length === 0) return null;
  const failed = checks.find((c) => !c.ok);
  return (
    <section class="block">
      <h3>Checks Forge ran</h3>
      <ul class="checks">
        {checks.map((c) => (
          <li>
            <span class={c.ok ? "pass" : "fail"}>{c.ok ? "Passed" : "Failed"}</span> {checkLine(c)}
          </li>
        ))}
      </ul>
      {failed?.detail !== undefined && failed.detail.trim() !== "" && <pre class="log">{failed.detail}</pre>}
    </section>
  );
}

/** The step a ticket waits on the owner for, or null. */
function stepOf(item: Item): OwnerStep | null {
  return item.state === "needs_you" && item.owner_step !== null ? (JSON.parse(item.owner_step) as OwnerStep) : null;
}

/** An epic's plan: each ticket with what it changes, how it's checked and what it waits for. */
function Plan({ item }: { item: Item }) {
  const plan = JSON.parse(item.plan!) as PlannedTicket[];
  const shape = item.plan_shape;
  const titled = (k: string) => plan.find((x) => x.key === k)?.title ?? k;
  return (
    <section class="block">
      <h3>
        The plan: {plan.length} {plan.length === 1 ? "ticket" : "tickets"}
        {shape !== null && ` in ${shape.waves.length} ${shape.waves.length === 1 ? "wave" : "waves"}`}
      </h3>
      {shape !== null && shape.waves.length > 1 && (
        <>
          <p class="sub">Each wave starts once the one before it is done; tickets in a wave run side by side.</p>
          <ol class="plan">
            {shape.waves.map((w) => (
              <li>{w.map(titled).join(" · ")}</li>
            ))}
          </ol>
        </>
      )}
      {shape !== null && shape.clashes.length > 0 && (
        <p class="sub">
          Can't run together because they share files:{" "}
          {shape.clashes.map((c) => `${titled(c.a)} and ${titled(c.b)} (${c.paths.join(", ")})`).join("; ")}
        </p>
      )}
      <ol class="plan">
        {plan.map((c) => (
          <li>
            <strong>{c.title}</strong>
            {c.body.trim() !== "" && <p class="pre">{c.body}</p>}
            <p class="sub">Changes {c.paths.map((p) => <code>{p}</code>).reduce<ComponentChildren[]>((a, x, i) => (i === 0 ? [x] : [...a, ", ", x]), [])}</p>
            <p class="sub">{c.accept === null ? "No acceptance command" : <>Done when <code>{c.accept}</code> passes</>}</p>
            {c.depends_on.length > 0 && <p class="sub">After {c.depends_on.map((k) => plan.find((x) => x.key === k)?.title ?? k).join(", ")}</p>}
            {(c.owner_step ?? null) !== null && <p class="sub">Needs you partway: {c.owner_step}</p>}
            {(c.ci ?? null) !== null && <p class="sub">May change CI: {c.ci}</p>}
            {(c.hosts ?? []).length > 0 && (
              <p class="sub">
                Also reaches {(c.hosts ?? []).map((h) => <><code>{h.host}</code> ({h.why})</>).reduce<ComponentChildren[]>((a, x, i) => (i === 0 ? [x] : [...a, ", ", x]), [])}
              </p>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** A split: the epics a spec too big for one epic becomes, in order. */
function Split({ item }: { item: Item }) {
  const split = JSON.parse(item.split!) as PlannedEpic[];
  return (
    <section class="block">
      <h3>The plan: split into {split.length} epics</h3>
      <p class="sub">Too big for one epic. Each is planned on its own once the epics it comes after have merged, and its plan comes to you.</p>
      <ol class="plan">
        {split.map((e) => (
          <li>
            <strong>{e.title}</strong>
            <p class="pre">{e.body}</p>
            {e.depends_on.length > 0 && <p class="sub">After {e.depends_on.map((k) => split.find((x) => x.key === k)?.title ?? k).join(", ")}</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** An idea's spec from intake, and the idea it came from. */
function IdeaSpec({ item }: { item: Item }) {
  const spec = item.spec === null ? null : (JSON.parse(item.spec) as Spec);
  return (
    <>
      {spec !== null && (
        <section class="block">
          <h3>{spec.new_project === null ? `Spec for ${spec.project}` : `Spec for a new project, ${spec.new_project.name}`}</h3>
          <p>
            <strong>{spec.title}</strong>
          </p>
          <p class="pre">{spec.body}</p>
        </section>
      )}
      {item.body.trim() !== "" && (
        <section class="block">
          <h3>The idea</h3>
          <p class="pre">{item.body}</p>
        </section>
      )}
    </>
  );
}

function NeedsYou({ item, d, note, setNote }: { item: Item; d: TicketDetail | null; note: string; setNote: (s: string) => void }) {
  // An idea's or epic's text is shown with its spec below, so it isn't repeated here.
  const body = d?.result?.summary ?? (item.type === "ticket" ? item.body : "");
  const step = stepOf(item);
  if (step !== null) {
    return (
      <div class="stack">
        {body.trim() !== "" && <p class="lead">{body}</p>}
        <section class="block">
          <h3>The agent needs you to do this, on {step.where}</h3>
          <pre class="log">{step.do}</pre>
          <p class="sub">Forge doesn't do it for you. When it's done, paste back what it asks for and press Done; the next run carries on from there.</p>
        </section>
        <div class="note-box">
          <label for="note">Paste back: {step.paste_back}</label>
          <textarea id="note" rows={6} class="mono-input" placeholder="Or, if you couldn't, say why and press Can't do." value={note} onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)} />
        </div>
        {d !== null && <Checks checks={d.checks} />}
      </div>
    );
  }
  return (
    <div class="stack">
      {body.trim() !== "" && <p class="lead">{body}</p>}
      <section class="block">
        <h3>Why it's waiting for you</h3>
        <p>
          <Linked text={item.reason ?? "Forge stopped on it."} />
        </p>
      </section>
      {d?.result?.notes != null && !(item.reason ?? "").includes(d.result.notes) && (
        <section class="block">
          <h3>Notes from the agent</h3>
          <p class="pre">{d.result.notes}</p>
        </section>
      )}
      {(item.type === "idea" || item.type === "epic") && <IdeaSpec item={item} />}
      {item.plan !== null && <Plan item={item} />}
      {item.split !== null && <Split item={item} />}
      {d !== null && <Checks checks={d.checks} />}
      <div class="note-box">
        <label for="note">Note for the next agent</label>
        <textarea id="note" rows={2} placeholder="Optional. Read before it starts." value={note} onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)} />
      </div>
    </div>
  );
}

function PullRequest(p: { item: Item; d: TicketDetail | null; cm: Commenting; onHeads: (h: Record<string, string>) => void; note: string; setNote: (s: string) => void }) {
  const { item, d } = p;
  const review = (d?.checks ?? []).flatMap((c) => (c.needsReview ?? []).map((p) => `${c.repo}/${p}`));
  const phone = useMedia(PHONE);
  return (
    <div class="stack">
      {d?.result !== null && d?.result !== undefined && <p class="lead">{d.result.summary}</p>}
      <section class="block">
        <h3>Why it's waiting for you</h3>
        <p>
          {review.length > 0
            ? `It changes paths the project always wants you to review: ${review.join(", ")}. Every check passed.`
            : "Every check passed and Forge opened the pull request."}{" "}
          {d?.approved_at != null
            ? `You approved it in Forge (${new Date(d.approved_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}); Merge it once GitHub's checks pass, and it leaves this list.`
            : d?.approved_on_github != null
              ? `${d.approved_on_github.by} approved it on GitHub (${new Date(d.approved_on_github.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}); Merge it once GitHub's checks pass, and it leaves this list.`
              : "Review it here: Approve, or Send back with comments on its lines, then Merge. It leaves this list once it's merged or closed, here or on GitHub."}
        </p>
      </section>
      <ul class="links">
        {item.prs.map((p) => (
          <li>
            <a href={p.url} target="_blank" rel="noreferrer">
              {p.repo} #{p.number}
            </a>{" "}
            <span class="dim">{p.state}</span>
          </li>
        ))}
      </ul>
      {d !== null && <Checks checks={d.checks} />}
      {/* Drawn again after an approval, which marks this head reviewed. */}
      <DiffView key={d?.approved_at ?? ""} ticket={item.id} project={item.project} phone={phone} cm={p.cm} onHeads={p.onHeads} />
      <div class="note-box">
        <label for="note">Your review</label>
        <textarea id="note" rows={3} placeholder="Optional. Posted to the PR; on Send back, the next agent reads it with your line comments." value={p.note} onInput={(e) => p.setNote((e.target as HTMLTextAreaElement).value)} />
      </div>
    </div>
  );
}

function Running({ item }: { item: Item }) {
  const run = item.run;
  const [lines, setLines] = useState<LogLine[]>([]);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (run === null) return;
    let last = 0;
    let alive = true;
    setLines([]);
    const poll = () =>
      api.runLog(run.id, last).then(
        (more) => {
          if (!alive || more.length === 0) return;
          last = more.at(-1)!.id;
          setLines((ls) => [...ls, ...more].slice(-500));
        },
        () => {},
      );
    void poll();
    const t = setInterval(poll, 1500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [run?.id]);
  useEffect(() => {
    const el = box.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [lines.length]);

  if (run === null) return <p class="lead">Setting up the sandbox…</p>;
  const facts: [string, string][] = [];
  if (run.spend_limit_usd !== null) facts.push(["Budget", `${spendPct(item)}% of ${money(run.spend_limit_usd)} used (${money(run.spend_usd)})`]);
  if (run.minutes_limit !== null) facts.push(["Time", `${Math.round((Date.now() - Date.parse(run.started_at)) / 60_000)} of ${run.minutes_limit} min`]);
  if (run.model !== null) facts.push(["Model", run.model]);
  facts.push(["Pushes to", `agent/${item.id} only, by Forge after its checks`]);
  return (
    <div class="stack wide">
      <div class="log" role="log" aria-label="Agent output" ref={box}>
        {lines.length === 0 && <div class="log-line dim">Waiting for the agent's first output…</div>}
        {lines.map((l) => (
          <div class="log-line">
            <span class="log-time">{clock(l.at)}</span>
            <span class={`log-text ${l.kind}`}>{l.kind === "tool" && !l.line.startsWith("[") ? `[${l.line}]` : l.line}</span>
          </div>
        ))}
      </div>
      <Meta rows={facts} />
    </div>
  );
}

/** A parked item: what it is, and its backlog details, edited in place. */
function BacklogItem({ item, reload }: { item: Item; reload: () => void }) {
  const [why, setWhy] = useState(item.why ?? "");
  const [size, setSize] = useState(item.size ?? "");
  const [priority, setPriority] = useState(String(item.priority));
  const [tags, setTags] = useState((JSON.parse(item.tags) as string[]).join(", "));
  const [revisit, setRevisit] = useState(item.revisit_on ?? "");
  const [error, busy, act] = useAction(reload);
  const links = JSON.parse(item.links) as { kind: string; ref: string }[];
  const save = () =>
    act(() =>
      api.editBacklog(item.id, {
        why: why.trim() === "" ? null : why,
        size: size === "" ? null : (size as "S" | "M" | "L"),
        priority: Number.parseInt(priority, 10) || 0,
        tags: tags
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t !== ""),
        revisit_on: revisit === "" ? null : revisit,
      }),
    );
  return (
    <div class="stack">
      <p class="sub">
        {item.project === "" ? "An idea without a project: promoting it sends it to intake." : `In ${item.project}'s backlog: promoting it sends it to planning as an epic.`}
      </p>
      {item.spec !== null ? <IdeaSpec item={item} /> : item.body.trim() !== "" && <p class="pre">{item.body}</p>}
      {links.length > 0 && (
        <section class="block">
          <h3>Links</h3>
          <ul>
            {links.map((l) => (
              <li>
                {l.kind}: {l.kind === "url" ? <a href={l.ref}>{l.ref}</a> : l.ref}
              </li>
            ))}
          </ul>
        </section>
      )}
      <div class="note-box">
        <label for="why">Why it matters</label>
        <textarea id="why" rows={2} value={why} onInput={(e) => setWhy((e.target as HTMLTextAreaElement).value)} />
        <div class="entry-foot">
          <select aria-label="Size" value={size} onChange={(e) => setSize((e.target as HTMLSelectElement).value)}>
            <option value="">No size</option>
            <option value="S">Small</option>
            <option value="M">Medium</option>
            <option value="L">Large</option>
          </select>
          <label class="hint">
            Priority <input class="narrow" type="number" value={priority} onInput={(e) => setPriority((e.target as HTMLInputElement).value)} />
          </label>
          <input aria-label="Tags, separated by commas" placeholder="Tags, separated by commas" value={tags} onInput={(e) => setTags((e.target as HTMLInputElement).value)} />
          <label class="hint">
            Revisit on <input type="date" value={revisit} onInput={(e) => setRevisit((e.target as HTMLInputElement).value)} />
          </label>
          <button type="button" class="btn" disabled={busy} onClick={save}>
            Save
          </button>
        </div>
        {error !== null && <span class="field-problem">{error}</span>}
        <span class="hint">On its revisit day it comes back to Needs you.</span>
      </div>
    </div>
  );
}

function Queued({ item }: { item: Item }) {
  const ahead = (item.position ?? 1) - 1;
  const waits = item.waiting_for.map((w) =>
    w.paths.length > 0
      ? `#${w.id} (running, and it changes the same ${w.paths.length === 1 ? "file" : "files"}: ${w.paths.join(", ")})`
      : `#${w.id} (${w.state === "parked" ? "parked in the backlog" : w.state === "done" ? "not merged yet" : w.state.replace("_", " ")})`,
  );
  return (
    <div class="stack">
      <p class="lead">
        <Linked
          text={
            item.held !== null
              ? `On hold: ${item.held.reason}. It starts once you resume ${item.held.scope === "machine" ? "Forge" : "the project"}.`
              : waits.length > 0
                ? `Waiting for ${waits.join(", ")}. It starts once ${waits.length === 1 ? "that is" : "those are"} done.`
                : ahead === 0
                  ? "Starts as soon as a sandbox frees up."
                  : `Starts after ${ahead} ${ahead === 1 ? "ticket" : "tickets"} ahead of it.`
          }
        />
      </p>
      {item.note !== null && (
        <section class="block">
          <h3>Your note for the next agent</h3>
          <p class="pre">{item.note}</p>
        </section>
      )}
      {item.body.trim() !== "" && (
        <section class="block">
          <h3>What the agent reads</h3>
          <p class="pre">{item.body}</p>
        </section>
      )}
      {item.accept !== null && (
        <section class="block">
          <h3>Acceptance command</h3>
          <pre class="log">{item.accept}</pre>
        </section>
      )}
    </div>
  );
}

/** Each run: its stage, how it ended, how long it took, what it spent, on which model. */
function Runs({ runs }: { runs: TicketDetail["runs"] }) {
  const total = runs.reduce((n, r) => n + r.spend_usd, 0);
  return (
    <details class="history">
      <summary>
        Runs ({runs.length}, {money(total)} in all)
      </summary>
      <ul class="runs">
        {runs.map((r) => (
          <li>
            <strong>{r.stage}</strong> <span class={r.state === "succeeded" ? "pass" : r.state === "failed" ? "fail" : "dim"}>{r.state}</span>
            <span class="dim">
              {" "}
              · {dayAndTime(r.started_at)} · {r.ended_at === null ? "still running" : `${Math.max(1, Math.round((Date.parse(r.ended_at) - Date.parse(r.started_at)) / 60_000))} min`} · {money(r.spend_usd)}
              {r.model !== null && ` · ${r.model}`}
            </span>
            {r.reason !== null && <div class="dim">{r.reason}</div>}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** A queued ticket's text, edited before an agent picks it up. */
function EditQueued({ item, done }: { item: Item; done: (saved: boolean) => void }) {
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [accept, setAccept] = useState(item.accept ?? "");
  const [after, setAfter] = useState((JSON.parse(item.depends_on) as number[]).map((n) => `#${n}`).join(", "));
  const [bad, setBad] = useState<string | null>(null);
  const [error, busy, act] = useAction(() => done(true));
  const save = () => {
    const ids = ticketList(after);
    if (ids === null) return setBad("Starts after: ticket numbers only, like #31, #34");
    setBad(null);
    act(() => api.editTicket(item.id, { title, body, accept: accept.trim() === "" ? null : accept, after: ids }));
  };
  return (
    <form
      class="note-box edit"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      onKeyDown={(e) => e.key === "Escape" && done(false)}
    >
      <label for="edit-title">Title</label>
      <input id="edit-title" ref={(el) => el?.focus()} value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
      <label for="edit-body">What the agent reads</label>
      <textarea id="edit-body" rows={8} value={body} onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)} />
      <label for="edit-accept">Acceptance command</label>
      <input id="edit-accept" class="mono" placeholder="Optional, e.g. bun test feed" value={accept} onInput={(e) => setAccept((e.target as HTMLInputElement).value)} />
      <label for="edit-after">Starts after</label>
      <input id="edit-after" placeholder="Optional: ticket numbers, e.g. #31, #34" value={after} onInput={(e) => setAfter((e.target as HTMLInputElement).value)} />
      {(bad ?? error) !== null && <span class="field-problem">{bad ?? error}</span>}
      <div class="entry-foot">
        <button type="button" class="btn" onClick={() => done(false)}>
          Cancel
        </button>
        <button type="submit" class="btn primary" disabled={busy || title.trim() === ""}>
          Save
        </button>
      </div>
    </form>
  );
}

function History({ d }: { d: TicketDetail }) {
  return (
    <details class="history">
      <summary>History ({d.history.length} events)</summary>
      <div class="log">
        {d.history.map((h) => (
          <div class="log-line">
            <span class="log-time">{clock(h.at)}</span>
            <span class="log-text">
              <span class="dim">{h.kind}</span> <Linked text={h.text.map((t) => t.trim()).join("\n")} />
            </span>
          </div>
        ))}
      </div>
    </details>
  );
}

function Group({ name, rows, foot }: { name: string; rows: [string, string][]; foot?: string }) {
  return (
    <div class="group">
      <h3>{name}</h3>
      <div class="group-box">
        {rows.map(([k, v]) => (
          <div class="group-row">
            <span>{k}</span>
            <span class="dim">{v}</span>
          </div>
        ))}
      </div>
      {foot !== undefined && <span class="group-foot">{foot}</span>}
    </div>
  );
}

/** The GitHub repo check for a project's repos: what's missing and how to fix it. */
function GitHubSetup({ name, enforce }: { name: string; enforce: boolean }) {
  const [results, setResults] = useState<Awaited<ReturnType<typeof api.githubCheck>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const check = useCallback(() => {
    setChecking(true);
    setError(null);
    api.githubCheck(name).then(
      (r) => {
        setResults(r);
        setChecking(false);
      },
      (e: unknown) => {
        setError((e as Error).message);
        setChecking(false);
      },
    );
  }, [name]);
  useEffect(check, [check]);
  const rows: [string, string][] =
    results === null
      ? [[checking ? "Checking…" : (error ?? ""), ""]]
      : results.length === 0
        ? [["No repos on github.com", "nothing to check"]]
        : results.flatMap((r) => (r.ok ? [[r.repo, "Set up as Forge needs"] as [string, string]] : r.problems.map((p) => [p.what, p.fix] as [string, string])));
  const failing = results?.some((r) => !r.ok) ?? false;
  return (
    <div class="group">
      <h3>
        GitHub setup{" "}
        <button type="button" class="link-button" disabled={checking} onClick={check}>
          Check again
        </button>
      </h3>
      <div class="group-box">
        {rows.map(([k, v]) => (
          <div class="group-row">
            <span class={failing ? "fail" : undefined}>{k}</span>
            <span class="dim">{v}</span>
          </div>
        ))}
      </div>
      <span class="group-foot">
        {failing ? (enforce ? "Forge won't run this project's tickets until these are fixed." : "github_check: warn, so tickets still run.") : "Forge checks this before every run."}
      </span>
    </div>
  );
}

function Rules({ name, reload, control, openCode }: { name: string; reload: () => void; control: string; openCode: () => void }) {
  const [p, setProject] = useState<ProjectDetail | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [review, setReview] = useState<{ diff: DiffLine[]; problems: string[] } | null>(null);
  const [error, busy, act] = useAction();
  const fetchProject = useCallback(
    () =>
      api.project(name).then((x) => {
        setProject(x);
        if (!x.exists) setEditing(x.text);
      }),
    [name],
  );
  useEffect(() => {
    void fetchProject();
  }, [fetchProject]);
  if (p === null) return null;
  const m = p.manifest;

  const pauseButton = p.exists && (
    <button
      type="button"
      class="btn"
      disabled={busy}
      title={p.paused !== null ? "Let this project's queued tickets start again" : "Start no new work for this project; running tickets finish"}
      onClick={() =>
        act(() =>
          api.pauseProject(name, p.paused === null).then(() => {
            reload();
            return fetchProject();
          }),
        )
      }
    >
      {p.paused !== null ? "Resume project" : "Pause project"}
    </button>
  );
  const actions =
    editing === null ? (
      <>
        <button type="button" class="btn" onClick={() => setEditing(p.text)}>
          Edit rules
        </button>
        {pauseButton}
        {p.exists && (
          <button type="button" class="btn" onClick={openCode}>
            Browse code
          </button>
        )}
      </>
    ) : review === null ? (
      <>
        <button type="button" class="btn primary" disabled={busy} onClick={() => act(() => api.previewProject(name, editing).then(setReview))}>
          Review change
        </button>
        {p.exists && (
          <button type="button" class="btn" onClick={() => setEditing(null)}>
            Cancel
          </button>
        )}
      </>
    ) : control !== "local" ? (
      // Forge only pushes agent/* branches (AGENTS.md rule 3), so in GitHub mode the owner commits the change.
      <>
        <button type="button" class="btn primary" disabled={review.problems.length > 0} onClick={() => act(() => navigator.clipboard.writeText(editing))}>
          Copy new file
        </button>
        <a
          class="btn"
          target="_blank"
          rel="noreferrer"
          href={`https://github.com/${control.slice("github:".length)}/${p.exists ? "edit" : "new"}/HEAD/${p.exists ? p.file : `?filename=${encodeURIComponent(p.file)}`}`}
        >
          Open on GitHub
        </a>
        <button type="button" class="btn" onClick={() => setReview(null)}>
          Keep editing
        </button>
      </>
    ) : (
      <>
        <button
          type="button"
          class="btn primary"
          disabled={busy || review.problems.length > 0 || !review.diff.some((l) => l.op !== " ")}
          title="Commit the change to the control folder. Runs that start afterwards use it."
          onClick={() =>
            act(() =>
              api.saveProject(name, editing, p.hash).then(() => {
                setEditing(null);
                setReview(null);
                reload();
                return fetchProject();
              }),
            )
          }
        >
          Commit change
        </button>
        <button type="button" class="btn" onClick={() => setReview(null)}>
          Keep editing
        </button>
      </>
    );

  const meta: [string, ComponentChildren][] = [["File", `control/${p.file}`]];
  if (p.last_change !== null) meta.push(["Changed", `${new Date(p.last_change.at).toLocaleDateString([], { month: "short", day: "numeric" })} by ${p.last_change.author}`]);

  return (
    <>
      <Toolbar>{actions}</Toolbar>
      <div class="detail-body">
        <h2>{p.exists ? "Rules and limits" : `New project: ${name}`}</h2>
        <Meta rows={meta} />
        {error !== null && <p class="error">{error}</p>}
        {p.paused !== null && <p class="error">Paused: {p.paused.reason}. Running tickets finish; queued ones wait until you resume it. To stop running ones too, use Stop on each, or Stop all agents.</p>}
        <div class="rule" />
        {editing !== null && review === null && (
          <div class="stack wide">
            <textarea class="yaml" aria-label={`control/${p.file}`} spellcheck={false} value={editing} onInput={(e) => setEditing((e.target as HTMLTextAreaElement).value)} />
            <span class="group-foot">
              {control === "local"
                ? "Forge checks the file before it's saved. Changes apply to runs that start afterwards."
                : `Rules come from ${control.slice("github:".length)}. Review the change here, then commit it there; Forge picks it up within a minute, after checking it.`}
            </span>
          </div>
        )}
        {review !== null && (
          <div class="stack wide">
            {review.problems.length > 0 && (
              <section class="block">
                <h3>Forge can't save this</h3>
                <ul class="problems">
                  {review.problems.map((x) => (
                    <li>{x}</li>
                  ))}
                </ul>
              </section>
            )}
            {!review.diff.some((l) => l.op !== " ") && <p>Nothing changed.</p>}
            <pre class="log diff">
              {review.diff.map((l) => (
                <div class={l.op === "+" ? "add" : l.op === "-" ? "del" : "same"}>
                  {l.op} {l.text}
                </div>
              ))}
            </pre>
          </div>
        )}
        {editing === null && p.problems.length > 0 && (
          <section class="block">
            <h3>This manifest doesn't load, so its tickets can't run</h3>
            <ul class="problems">
              {p.problems.map((x) => (
                <li>{x}</li>
              ))}
            </ul>
          </section>
        )}
        {editing === null && m !== null && (
          <div class="groups">
            <Group name="Repos" rows={m.repos.map((r) => [r.name, r.check.split("\n")[0]!.slice(0, 60)])} foot={m.repos.length > 1 ? "Agents get every repo in one workspace." : "The command Forge runs before it pushes."} />
            <Group
              name="Limits"
              rows={[
                ["Spend per run", money(m.limits.spend_per_run_usd)],
                ["Time per run", `${m.limits.minutes_per_run} min`],
                ["Agents at once", String(m.concurrency.max_agents)],
                ["Spend per day", m.limits.spend_per_day_usd === null ? `No cap (${money(p.spent.project_today)} today)` : `${money(p.spent.project_today)} of ${money(m.limits.spend_per_day_usd)} today`],
                [
                  "Spend per month",
                  m.limits.spend_per_month_usd === null ? `No cap (${money(p.spent.project_month)} this month)` : `${money(p.spent.project_month)} of ${money(m.limits.spend_per_month_usd)} this month`,
                ],
              ]}
              foot="API-equivalent spend, by Forge's own count, in UTC days and months. Reaching a cap pauses the project."
            />
            <Group
              name="Agents"
              rows={[
                ["Planner", `Claude Code, ${m.agents.planner.model}`],
                ["Implementer", `Claude Code, ${m.agents.implementer.model}`],
                ["Reviewer", `Claude Code, ${m.agents.reviewer.model}`],
              ]}
              foot="Intake and planning use the planner; plan and code review use the reviewer."
            />
            <GitHubSetup name={name} enforce={m.github_check === "enforce"} />
            {m.always_needs_you.length > 0 && (
              <Group name="Always needs you" rows={m.always_needs_you.map((p) => [p, "PR waits for your review"])} foot="Pull requests touching these are never merged automatically." />
            )}
            {m.never_touch.length > 0 && <Group name="Never touch" rows={m.never_touch.map((p) => [p, "checks fail"])} foot="A run whose commits touch these fails its checks." />}
            <Group
              name="Agents can"
              rows={[
                ["Push", "Nothing; Forge pushes agent/* branches"],
                ["Merge", "Never"],
                ["Change CI workflows", "Never"],
                ["Reach", m.egress.length > 0 ? m.egress.join(", ") : "Nothing"],
              ]}
              foot="Enforced by the sandbox's network policy and Forge's checks. Agents also reach the model API, which Forge adds itself; check sandboxes never do."
            />
          </div>
        )}
      </div>
    </>
  );
}

render(<App />, document.getElementById("root")!);
