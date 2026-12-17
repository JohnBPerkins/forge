# Forge's app design

The mockups were made on 2 December 2026, on the private "Forge dashboard mockups" canvas in claude.ai. The files here are their source, copied so that anyone working on the app, including Forge's own agents, can read them.

| File | Screen | Built in |
| --- | --- | --- |
| `main.dc.html` | Main window: sidebar, list, detail | Phase 2, task 3 |
| `settings.dc.html` | Settings window: General, Keys, Access | Phase 4, task 1 |
| `phone.dc.html` | Phone: Needs you and Running, with a decision sheet | Phase 4, task 3 |

Each file is a design component: HTML with inline styles, plus a script at the bottom that holds the sample data and the click behaviour. They need the design canvas's runtime to render, so read them as a spec rather than opening them in a browser. The colours, sizes and copy are exact.

## How the main window is laid out now

The mockups show a sidebar of Needs you, Running, Queued and Backlog. Since December 2026 (from `docs/ui-audit.md`) it is:

- **Go to… (⌘K):** a ticket by number or title, open or finished, a project or a page.
- **Needs you:** decisions and pull requests, in focus mode or as a list.
- **Work:** every open ticket in one list, grouped Needs you, Running, Queued and Backlog, with Active, Backlog and All filters and a search box. Its count is what's running and queued.
- **Epics:** each epic with where it is (planning, plan ready, building, PR open, landed) and how many of its tickets are finished. An epic's page shows its tickets wave by wave.
- **History:** finished tickets, newest first: how each ended, its PRs, its runs, time and spend.
- Problems, Usage, Code, Schedules, Settings, then the projects. Code keeps its own links (`#/code/<project>/…`). A project opens on its Work, with tabs for Epics, History and Rules.

Every place is in the URL's hash (`#/work?project=forge&t=33`), so reloading, Back and pasted links work, and `#/t/33` opens ticket 33 wherever it is. Every `#33` in the app is such a link. The phone keeps two tabs, Needs you and Work, with the rest under More.

A ticket's page says what it starts after and what it unblocks, and lists its runs. A queued ticket can be edited. Quick entry adds a ticket (optionally after others), an epic for Forge to plan, an idea, or a backlog item.

## Rules

From `docs/plan.md`:

- The system font (SF Pro on Apple devices). IBM Plex Mono only for logs.
- One accent, Mac selection blue, for the selected row and the primary button.
- Colour elsewhere only where it means something: green for passing tests, red for failures and Stop.
- Grouped boxes only in settings-style views: project rules and the Settings window.
- No decorative dots or coloured badges.
- Specific copy that says what an agent found, why something waits, and what a button does.

## Tokens (dark, from the main window)

| Use | Value |
| --- | --- |
| Window background | `#1E1E1E` |
| Sidebar | `#282828` |
| Dividers | `#111111`; row separators `#2A2A2A` |
| Text | `#E6E6E6`; secondary `#9A9A9A`; tertiary `#888888` |
| Accent: selected row, primary button | `#1A62D6`, white text |
| Accent: icons and links | `#4C9AFF` |
| Secondary button | `#5A5A5A`, text `#F2F2F2`, 24px high, radius 5px |
| Destructive text (Stop) | `#FF8E84` |
| Passing | `#5FC27E` |
| Log background | `#151515`, IBM Plex Mono 12px |
| Grouped box | `#262626`, 1px ring `#343434`, radius 8px |
| Hover | `rgba(255,255,255,.05)` |
| Focus ring | 3px `rgba(26,98,214,.7)` |
| Base type | 13px, line height 1.38; list title 15px bold; detail title 20px bold |

The phone view uses iOS's own dark palette: background `#000000`, cards `#1C1C1E`, accent `#0B6FE8`, 17px text.

## What the samples show that Phase 2 doesn't build

The sample data covers the whole plan. These parts come later, and Phase 2's main window leaves them out:

- **Phase 3:** epics, ideas, the New idea box, proposed tickets, stages (planner, reviewer), and "Creates these tickets".
- **Phase 4:** the Settings window and its link, the phone view, GitHub tokens held by a proxy, and keys the proxy adds.

The quick-entry box adds tickets in Phase 2 and ideas from Phase 3.
