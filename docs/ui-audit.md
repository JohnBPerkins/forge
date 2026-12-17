# UI audit: the app from a developer's point of view

December 14, 2026. Done against the app on validator (v0.1.x, after #66) with real data: the forge project, epics 8 and 22, 12 backlog items. It reads as a spec too, so it can go to Forge as an epic.

## What a developer asks the app, and whether it answers

| Question | Today |
|---|---|
| What needs me right now? | **Yes.** Needs you, with focus mode. |
| What's running, and what is it doing? | **Yes.** Running shows the agent's live log. |
| How far along is epic 8? What's left, and what's blocking it? | **No.** An approved epic moves to `done` and leaves every list. Its children say "from epic #8", but #8 can't be opened. |
| What did Forge do last week? Which PR came from which ticket? What did it cost? | **No.** Done and closed tickets appear nowhere, although `GET /api/tickets` returns them. |
| What's going on in project X? | **Partly.** The project page lists its open items in one flat list: running, queued and backlog ideas mixed together, with "Rules and limits" as the first row. |
| Why hasn't ticket N started? | **Partly.** Dependencies and shared files since #64 and #66, but nothing on the project's agent limit, spend caps or the epic's budget. |
| Where's ticket 29? | **No.** There's no search, ticket ids aren't links, and there are no URLs: a reload or the browser's Back loses your place, and you can't paste a link to a ticket. |

## Findings

### Structure

1. **Statuses are pages.** Needs you, Running, Queued and Backlog are four sidebar entries, but they're four filters over one set of tickets. You switch pages to follow one ticket through its life, and you never see the whole picture at once. Only *Needs you* earns its own place, because it's a call to action. The rest should be one Work view with status as a grouping.
2. **Epics are invisible.** There's no list of epics, no epic page and no progress. Planning is now where speed comes from (see `src/core/plan-shape.ts`), so you need to see an epic's waves, what's done, what's running and what's holding the next wave up.
3. **No history.** Finished work vanishes. There's no place to see what merged, what was rejected, how long things took or what they cost per ticket.
4. **The project page is a dump.** It's a flat list of every open item, ideas mixed in with running work, and settings (Rules and limits) is a row in that list.
5. **The `example` project** sits in the sidebar like a real project. It's the template for new projects.
6. **Global and per-project views overlap.** Running, Queued and Backlog cover all projects; the project page covers one project but every status. There's no "Running in forge" or "forge's backlog".

### Lists

7. **Rows carry little.** "#33 in forge, from epic #8" plus a time. There's no type or state badge, no PR number or state, no cost, no wave.
8. **No search, filters or sort.** There's no way to find a ticket by number or by words in its title, and no filtering by type, epic, state or date.
9. **Queued ideas look like tickets.** Ideas, epics and tickets share one row style; only the subline says which is which.

### Ticket detail

10. **Ids aren't links.** "#29", "from epic #8", "Waits on #31", the problem pages, the plan's ticket titles and History mention tickets you can't click.
11. **Missing context.** The epic it belongs to and which wave it's in, what it depends on and what it unblocks, its runs (each with outcome, time and cost; the API already returns `runs`), and its PR's state.
12. **Actions change with state, without a label.** Run next, Park and Remove; Approve, Merge, Send back and Reject. A destructive action sits next to the primary one with the same weight. It's fine once learned, but a state header ("Queued · position 2 · waits on #31") would explain the toolbar.
13. **Queued tickets can't be edited.** You can't fix a title, a body, the acceptance command or the dependencies while a ticket waits. The only options are Remove and add again, which loses its place.

### Creating work

14. **There's no direct way to say "plan this feature".** Quick entry makes a ticket, an idea (which goes through intake) or a backlog item. An epic comes only from an idea after intake, or by promoting a backlog item. For a developer who knows the project, "Epic: plan this" is the main way in, and it's two hops away.
15. **No dependencies or order at entry.** You can't say "after #33" when adding a ticket.

### Consistency

16. **Three different layouts.** Schedules and Settings are centered single columns, Usage is full width, and everything else is list plus detail. Problems is list plus detail but opens empty ("Nothing selected") even when it has items.
17. **Focus mode is unclear.** It's the default for Needs you, and the switch is a small "List" link in the header. It's unclear which mode you're in or why.
18. **Phone.** Needs you and Running as tabs, everything else in a "More…" select. That stays right for the phone. The Work view should replace Running there.

## Proposed structure

```
Sidebar
  Needs you              the inbox: decisions, PRs to review (focus mode as today)
  Work                   every ticket, one list (replaces Running, Queued, Backlog)
  Epics                  every epic, with progress
  Problems · Usage · Schedules · Settings
  Projects
    forge                Overview · Work · Epics · History · Rules
    + New project        (example hidden, or under "Templates")
```

- **A scope switcher** on Work, Epics and History: All projects, or one project. A project's Work is the same view, scoped.
- **Work view:**
  - one list, grouped by status into collapsible sections in life order: Needs you, Running, Queued, Backlog, Done recently;
  - chips to show Active (needs you, running, queued), Backlog, Done or All;
  - "Group by" status (default), epic or project;
  - a search box that matches `#33` or words in the title.
- **Epics view:** each epic as a card, showing:
  - its project, state (planning, waiting for plan approval, in progress, PR open, merged) and progress ("5 of 8 done");
  - its waves as a strip: done, running, waiting;
  - spend against its limit, and its PR.

  Opening one shows the epic page: its spec, the plan with its waves (from `plan_shape`), every child with its state, what blocks the next wave, and its brief and PR.
- **History:** done and closed tickets, newest first, searchable and filterable. Each row shows its outcome (merged, rejected, removed), its PR, time from added to merged, runs and cost.
- **Project overview:**
  - counts (needs you, running, queued, merged this week, spend this month);
  - its epics in progress;
  - what's running;
  - recent merges.

  Rules and limits moves to its own tab.
- **URLs:** `#/needs-you`, `#/work?project=forge&show=active`, `#/t/33`, `#/epics/8`, `#/p/forge/history`. Reloading, Back and pasting a link all work.
- **⌘K:** jump to a ticket by number or title, or to a project or a view.
- **Every `#n` in the app is a link** to that ticket's page.
- **Ticket header:**
  - type and state badges;
  - "Part of epic #8, wave 3 of 4";
  - "Waits on #31 (shares docs/code-viewer.md)" and "Unblocks #34, #35";
  - its PR and that PR's state.

  Below the header comes a Runs table (stage, outcome, time, cost, model), then the rest as today.
- **Edit while queued:** title, body, acceptance command and dependencies.
- **Quick entry kinds:** Ticket, Epic (plan it), Idea (Forge picks the project) or Backlog, plus an optional "After #n".

## Work, in waves

Each wave can run side by side; each depends only on the waves before it.

1. **Foundations** (3 tickets, in parallel):
   - Hash routing, and every `#n` as a link (app only).
   - `GET /api/history`: done and closed tickets, paged, filtered by project, type, outcome and text, each with its PRs, runs, time and cost.
   - `GET /api/epics` and `GET /api/epics/:id`: each epic with its children, states, plan shape, spend and PR, and what blocks its next wave.
2. **Views** (3 tickets, in parallel):
   - The Work view, replacing Running, Queued and Backlog in the sidebar and on the phone.
   - The Epics view and epic page.
   - The History view.
3. **Detail and entry** (3 tickets, in parallel):
   - The ticket header and runs table.
   - Edit while queued (`PUT /api/tickets/:id` for queued tickets only) and "After #n" at entry.
   - Quick entry kinds, including an epic straight from a spec.
4. **Finish** (3 tickets, in parallel):
   - Project overview and tabs; hide `example`.
   - ⌘K.
   - The docs: `docs/design/README.md` and the phone notes, for the new structure. No other ticket lists docs files, so docs hold nothing up.

Twelve tickets in four waves. Browser tests (`test/browser`) cover each new view, and the app's accessibility checks must keep passing.
