/**
 * The app's scaffold: the main window's three panes, filled from the admin
 * API and refreshed on every audit event. Task 3 builds out the real window
 * from docs/design/main.dc.html.
 */
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ApiError, me, tickets as fetchTickets, watchEvents, type Ticket } from "./api";

type View = "needs_you" | "running" | "queued";

const VIEWS: { id: View; label: string; empty: string }[] = [
  { id: "needs_you", label: "Needs you", empty: "Nothing needs you." },
  { id: "running", label: "Running", empty: "No agent is running." },
  { id: "queued", label: "Queued", empty: "Nothing is queued." },
];

function App() {
  const [refused, setRefused] = useState<string | null>(null);
  const [all, setAll] = useState<Ticket[] | null>(null);
  const [view, setView] = useState<View>("needs_you");

  useEffect(() => {
    const load = () =>
      fetchTickets().then(setAll, (e: unknown) => {
        if (e instanceof ApiError && e.status === 403) setRefused(e.message);
      });
    me().then(load, (e: unknown) => setRefused(e instanceof Error ? e.message : String(e)));
    return watchEvents(() => void load());
  }, []);

  if (refused !== null) {
    return (
      <main class="notice">
        <h1>Forge didn't let you in</h1>
        <p>{refused}</p>
      </main>
    );
  }

  const current = VIEWS.find((v) => v.id === view)!;
  const shown = (all ?? []).filter((t) => t.state === view);
  return (
    <div class="window">
      <nav class="sidebar" aria-label="Sidebar">
        {VIEWS.map((v) => {
          const n = (all ?? []).filter((t) => t.state === v.id).length;
          return (
            <button type="button" class="nav" aria-current={v.id === view ? "page" : undefined} onClick={() => setView(v.id)}>
              <span class="label">{v.label}</span>
              <span class="count">{n > 0 ? n : ""}</span>
            </button>
          );
        })}
      </nav>
      <section class="list" aria-label={current.label}>
        <header>
          <h1>{current.label}</h1>
          <span class="sub">{all === null ? "Loading…" : `${shown.length} ${shown.length === 1 ? "ticket" : "tickets"}`}</span>
        </header>
        {all !== null && shown.length === 0 && <p class="empty">{current.empty}</p>}
        {shown.map((t) => (
          <div class="row">
            <span class="title">{t.title}</span>
            <span class="meta">
              #{t.id} in {t.project}
            </span>
            {t.reason !== null && <span class="meta">{t.reason}</span>}
          </div>
        ))}
      </section>
      <section class="detail" aria-label="Detail" />
    </div>
  );
}

render(<App />, document.getElementById("root")!);
