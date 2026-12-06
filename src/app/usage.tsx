/**
 * The Usage screen: spend totals, per-day and month-to-date charts,
 * breakdowns, the most expensive tickets, rate-limit gauges and plan price
 * against API cost. Everything comes from `api.usage`; the only write is
 * `api.setPlanPrice`. Charts are inline SVG.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { FIVE_HOURS_MS, formatCountdown, resetCountdown, SEVEN_DAYS_MS } from "../core/usage-time";
import * as api from "./api";
import type { BreakdownEntry, DailyEntry, LimitGauge, Period, TopTicket, UsageResponse, UsageSums } from "./api";

const PERIODS: { id: Period; label: string; phrase: string }[] = [
  { id: "today", label: "Today", phrase: "today" },
  { id: "week", label: "This week", phrase: "this week" },
  { id: "month", label: "This month", phrase: "this month" },
];

const money = (n: number) => `$${n.toFixed(2)}`;
const share = (part: number, whole: number) => {
  if (!(whole > 0) || part <= 0) return "0%";
  const pct = (part / whole) * 100;
  return pct < 1 ? "<1%" : `${Math.round(pct)}%`;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Dec 6" from a local day key such as "2026-12-06". */
function dayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1).toLocaleDateString([], { month: "short", day: "numeric" });
}

const hhmm = (iso: string) => new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function Usage(p: { projects: string[]; isOpen: (project: string, id: number) => boolean; openTicket: (project: string, id: number) => void }) {
  const [period, setPeriod] = useState<Period>("month");
  const [scope, setScope] = useState("");
  const [data, setData] = useState<UsageResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  // Server time at the moment the report arrived, so countdowns follow the server's clock.
  const base = useRef({ server: Date.now(), local: Date.now() });

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    api.usage(period, scope === "" ? undefined : scope).then(
      (r) => {
        if (!live) return;
        base.current = { server: Date.parse(r.now), local: Date.now() };
        setData(r);
        setLoading(false);
      },
      (e: unknown) => {
        if (!live) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [period, scope, attempt]);

  const reload = () => setAttempt((n) => n + 1);
  const phrase = PERIODS.find((x) => x.id === period)?.phrase ?? period;
  const scopeName = scope === "" ? "the machine" : scope;

  return (
    <section class="usage" aria-label="Usage">
      <header class="list-head usage-head">
        <div class="list-titles">
          <h1>Usage</h1>
          <span class="sub">{data !== null ? `Local time (${data.timeZone}); weeks start Monday` : "Weeks start Monday"}</span>
        </div>
        <div class="usage-controls">
          <div class="segmented" role="group" aria-label="Period">
            {PERIODS.map((x) => (
              <button type="button" aria-pressed={period === x.id} onClick={() => setPeriod(x.id)}>
                {x.label}
              </button>
            ))}
          </div>
          <label class="sr-only" for="usage-scope">
            Scope
          </label>
          <select id="usage-scope" class="usage-select" value={scope} onChange={(e) => setScope((e.target as HTMLSelectElement).value)}>
            <option value="">Machine</option>
            {p.projects.map((name) => (
              <option value={name}>{name}</option>
            ))}
          </select>
        </div>
      </header>
      <div class="usage-body" aria-busy={loading}>
        {error !== null ? (
          <div class="usage-state" role="alert">
            <p class="error">Couldn't load usage: {error}</p>
            <button type="button" class="btn" onClick={reload}>
              Retry
            </button>
          </div>
        ) : data === null ? (
          <p class="usage-state dim">Loading usage…</p>
        ) : (
          <Report data={data} phrase={phrase} scopeName={scopeName} base={base.current} saved={reload} {...p} />
        )}
      </div>
    </section>
  );
}

function Report(p: {
  data: UsageResponse;
  phrase: string;
  scopeName: string;
  base: { server: number; local: number };
  saved: () => void;
  isOpen: (project: string, id: number) => boolean;
  openTicket: (project: string, id: number) => void;
}) {
  const d = p.data;
  const noSpend = d.totals.projects.length === 0 && d.totals.machine.month.calls === 0;
  return (
    <div class="usage-sections">
      {noSpend ? (
        <section class="usage-section">
          <p class="empty">No model use recorded yet</p>
        </section>
      ) : (
        <>
          <Totals data={d} />
          <section class="usage-section" aria-labelledby="u-daily">
            <h3 id="u-daily">
              Spend per day, {p.phrase}, {p.scopeName}
            </h3>
            <p class="usage-figure">
              {money(d.summary.costUsd)} <span class="dim">over {plural(d.summary.calls, "call")}</span>
              <Unpriced n={d.summary.unpriced} />
            </p>
            <DailyBars days={d.daily} />
          </section>
          <section class="usage-section" aria-labelledby="u-break">
            <h3 id="u-break">Breakdown, {p.phrase}</h3>
            {d.summary.calls === 0 ? (
              <p class="dim">No model use {p.phrase}.</p>
            ) : (
              <div class="usage-breakdowns">
                <Breakdown title="By project" rows={d.byProject} total={d.summary.costUsd} />
                <Breakdown title="By stage" rows={d.byStage} total={d.summary.costUsd} />
                <Breakdown title="By model" rows={d.byModel} total={d.summary.costUsd} />
              </div>
            )}
          </section>
          <TopTickets rows={d.topTickets} phrase={p.phrase} isOpen={p.isOpen} openTicket={p.openTicket} />
        </>
      )}
      <Limits gauges={d.limits.gauges} base={p.base} />
      <Plan data={d} phrase={p.phrase} scopeName={p.scopeName} saved={p.saved} />
    </div>
  );
}

function Unpriced({ n }: { n: number }) {
  if (n === 0) return null;
  return <span class="usage-unpriced">{` ${plural(n, "call")} on unpriced models, not in the sum`}</span>;
}

function Totals({ data }: { data: UsageResponse }) {
  const t = data.totals;
  const cell = (s: UsageSums) => (
    <td class="num">
      {money(s.costUsd)}
      {s.unpriced > 0 && <span class="usage-unpriced" title="Calls on models with no price, not in the sum">{` +${s.unpriced} unpriced`}</span>}
    </td>
  );
  return (
    <section class="usage-section" aria-labelledby="u-totals">
      <h3 id="u-totals">Totals</h3>
      <table class="usage-table">
        <thead>
          <tr>
            <th scope="col">Scope</th>
            <th scope="col" class="num">
              Today
            </th>
            <th scope="col" class="num">
              This week
            </th>
            <th scope="col" class="num">
              This month
            </th>
          </tr>
        </thead>
        <tbody>
          <tr class="strong">
            <th scope="row">Machine</th>
            {cell(t.machine.today)}
            {cell(t.machine.week)}
            {cell(t.machine.month)}
          </tr>
          {t.projects.map((r) => (
            <tr>
              <th scope="row">{r.project}</th>
              {cell(r.today)}
              {cell(r.week)}
              {cell(r.month)}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Rounds a chart's top up to 1, 2 or 5 times a power of ten. */
function niceMax(n: number): number {
  if (!(n > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(n));
  for (const m of [1, 2, 5, 10]) if (n <= m * pow) return m * pow;
  return 10 * pow;
}

const W = 640;
const H = 180;
const PAD = { l: 48, r: 12, t: 10, b: 24 };

function DailyBars({ days }: { days: DailyEntry[] }) {
  if (days.length === 0) return null;
  const top = niceMax(Math.max(...days.map((x) => x.costUsd)));
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const slot = iw / days.length;
  const bw = Math.max(2, Math.min(48, slot * 0.7));
  const every = days.length > 10 ? Math.ceil(days.length / 8) : 1;
  const peak = days.reduce((a, b) => (b.costUsd > a.costUsd ? b : a));
  const total = days.reduce((s, x) => s + x.costUsd, 0);
  const label = `Bar chart of spend per day from ${dayLabel(days[0]!.day)} to ${dayLabel(days[days.length - 1]!.day)}: ${money(total)} in all${
    peak.costUsd > 0 ? `, highest ${money(peak.costUsd)} on ${dayLabel(peak.day)}` : ""
  }.`;
  return (
    <svg class="usage-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      <Axis top={top} />
      {days.map((x, i) => {
        const h = (x.costUsd / top) * ih;
        const cx = PAD.l + slot * i + slot / 2;
        return (
          <g>
            <rect class="bar-fill" x={cx - bw / 2} y={PAD.t + ih - h} width={bw} height={h} rx="2">
              <title>{`${dayLabel(x.day)}: ${money(x.costUsd)}`}</title>
            </rect>
            {i % every === 0 && (
              <text class="tick" x={cx} y={H - 6} text-anchor="middle">
                {dayLabel(x.day)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** The baseline, a midline and the top, with their dollar values. */
function Axis({ top }: { top: number }) {
  const ih = H - PAD.t - PAD.b;
  return (
    <g aria-hidden="true">
      {[0, 0.5, 1].map((f) => {
        const y = PAD.t + ih - f * ih;
        return (
          <g>
            <line class={f === 0 ? "axis" : "grid"} x1={PAD.l} x2={W - PAD.r} y1={y} y2={y} />
            <text class="tick" x={PAD.l - 6} y={y + 4} text-anchor="end">
              {money(top * f)}
            </text>
          </g>
        );
      })}
    </g>
  );
}

function Breakdown({ title, rows, total }: { title: string; rows: BreakdownEntry[]; total: number }) {
  return (
    <table class="usage-table">
      <caption>{title}</caption>
      <thead class="sr-only">
        <tr>
          <th scope="col">Name</th>
          <th scope="col">Cost</th>
          <th scope="col">Share</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const pct = total > 0 ? Math.max(0, Math.min(100, (r.costUsd / total) * 100)) : 0;
          return (
            <tr>
              <th scope="row">
                <span class="usage-key">{r.key === "" ? "(none)" : r.key}</span>
                <span class="row-bar" aria-hidden="true">
                  <span style={{ width: `${pct}%` }} />
                </span>
              </th>
              <td class="num">
                {money(r.costUsd)}
                {r.unpriced > 0 && <span class="usage-unpriced">{` +${r.unpriced} unpriced`}</span>}
              </td>
              <td class="num dim">{share(r.costUsd, total)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function TopTickets(p: { rows: TopTicket[]; phrase: string; isOpen: (project: string, id: number) => boolean; openTicket: (project: string, id: number) => void }) {
  return (
    <section class="usage-section" aria-labelledby="u-top">
      <h3 id="u-top">Most expensive tickets, {p.phrase}</h3>
      {p.rows.length === 0 ? (
        <p class="dim">No tickets used a model {p.phrase}.</p>
      ) : (
        <table class="usage-table">
          <thead>
            <tr>
              <th scope="col">Ticket</th>
              <th scope="col">Project</th>
              <th scope="col" class="num">
                Cost
              </th>
            </tr>
          </thead>
          <tbody>
            {p.rows.map((t) => {
              const name = `#${t.ticketId} ${t.title ?? "(ticket removed)"}`;
              return (
                <tr>
                  <th scope="row" class="usage-ticket">
                    {p.isOpen(t.project, t.ticketId) ? (
                      <a
                        href={`#ticket-${t.ticketId}`}
                        onClick={(e) => {
                          e.preventDefault();
                          p.openTicket(t.project, t.ticketId);
                        }}
                      >
                        {name}
                      </a>
                    ) : (
                      <span title="Closed: no longer on the board">{name}</span>
                    )}
                  </th>
                  <td>{t.project}</td>
                  <td class="num">
                    {money(t.costUsd)}
                    {t.unpriced > 0 && <span class="usage-unpriced">{` +${t.unpriced} unpriced`}</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

const WINDOW_MS: Record<LimitGauge["window"], number> = { five_hour: FIVE_HOURS_MS, seven_day: SEVEN_DAYS_MS };

function Limits({ gauges, base }: { gauges: LimitGauge[]; base: { server: number; local: number } }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (gauges.length === 0) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [gauges.length]);
  const now = new Date(base.server + (Date.now() - base.local));
  return (
    <section class="usage-section" aria-labelledby="u-limits">
      <h3 id="u-limits">Rate limits</h3>
      {gauges.length === 0 ? (
        <p class="dim">No rate-limit readings yet; they appear after the first run on a subscription</p>
      ) : (
        <div class="usage-gauges">
          {gauges.map((g) => {
            const cd = resetCountdown(g.resetsAt, WINDOW_MS[g.window], now);
            const stale = g.outOfDate || (cd?.rolledOver ?? false);
            const pct = Math.round(g.percent);
            const fill = Math.max(0, Math.min(100, g.percent));
            return (
              <div class={`usage-gauge${stale ? " stale" : ""}`}>
                <div class="usage-gauge-top">
                  <span class="strong">{g.label} window</span>
                  <span>
                    {pct}% <span class="dim">used of the limit</span>
                  </span>
                </div>
                <div
                  class={`usage-meter${g.percent >= 90 ? " high" : ""}`}
                  role="meter"
                  aria-label={`${g.label} window used`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(100, Math.max(0, pct))}
                  aria-valuetext={`${pct}% of the limit${stale ? ", out of date" : ""}`}
                >
                  <div style={{ width: `${fill}%` }} />
                </div>
                <div class="usage-gauge-foot">
                  {cd === null ? (
                    <span class="dim">No reset time in the reading</span>
                  ) : (
                    <span>
                      Resets in {formatCountdown(cd.msLeft)} <span class="dim">({hhmm(cd.nextReset)})</span>
                    </span>
                  )}
                  <span class="dim">Read {hhmm(g.readingAt)}</span>
                </div>
                {stale && <p class="usage-stale">Out of date: the window has reset since this reading.</p>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function Plan(p: { data: UsageResponse; phrase: string; scopeName: string; saved: () => void }) {
  const d = p.data;
  const plan = d.planPriceUsd;
  const [text, setText] = useState(plan === null ? "" : String(plan));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sent = useRef<number | null>(plan);
  useEffect(() => {
    sent.current = plan;
    setText(plan === null ? "" : String(plan));
  }, [plan]);

  const save = (value: string) => {
    const raw = value.trim();
    const usd = raw === "" ? null : Number(raw);
    if (usd !== null && (!Number.isFinite(usd) || usd < 0)) {
      setError("Enter a dollar amount of 0 or more, or leave it empty.");
      return;
    }
    if (usd === sent.current) return;
    sent.current = usd;
    setBusy(true);
    setError(null);
    api.setPlanPrice(usd).then(
      () => {
        setBusy(false);
        p.saved();
      },
      (e: unknown) => {
        sent.current = plan;
        setBusy(false);
        setError(`Couldn't save the plan price: ${e instanceof Error ? e.message : String(e)}`);
      },
    );
  };

  const be = d.breakEven;
  const readout =
    be.percent === null
      ? null
      : `${Math.round(be.percent)}% of plan price; ${be.reachedOn !== null ? `break-even reached on ${dayLabel(be.reachedOn)}` : "not yet reached"}`;
  return (
    <section class="usage-section" aria-labelledby="u-plan">
      <h3 id="u-plan">Plan vs API cost</h3>
      <div class="usage-plan">
        <div>
          <div class="usage-figure">{money(d.summary.costUsd)}</div>
          <div class="dim">
            API-equivalent cost {p.phrase}, {p.scopeName}
          </div>
        </div>
        <div class="usage-plan-input">
          <label for="usage-plan">Monthly plan price (USD)</label>
          <input
            id="usage-plan"
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            placeholder="e.g. 200"
            value={text}
            disabled={busy}
            onInput={(e) => setText((e.target as HTMLInputElement).value)}
            onBlur={(e) => save((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                save((e.target as HTMLInputElement).value);
              }
            }}
          />
          {error !== null && (
            <span class="field-problem" role="alert">
              {error}
            </span>
          )}
        </div>
      </div>
      {plan === null || plan <= 0 ? (
        <p class="dim">Enter what your subscription costs each month to compare it with the API-equivalent cost of this month's use.</p>
      ) : (
        <>
          <p class="usage-readout">{readout}</p>
          <Cumulative points={be.cumulative} plan={plan} />
        </>
      )}
    </section>
  );
}

function Cumulative({ points, plan }: { points: { day: string; usd: number }[]; plan: number }) {
  if (points.length === 0) return null;
  const last = points[points.length - 1]!;
  const top = niceMax(Math.max(plan, last.usd) * 1.05);
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const x = (i: number) => PAD.l + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
  const y = (v: number) => PAD.t + ih - (v / top) * ih;
  const every = points.length > 10 ? Math.ceil(points.length / 8) : 1;
  const label = `Line chart of month-to-date API-equivalent cost: ${money(last.usd)} by ${dayLabel(last.day)}, against a plan price of ${money(plan)}.`;
  return (
    <svg class="usage-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      <Axis top={top} />
      <line class="break-even" x1={PAD.l} x2={W - PAD.r} y1={y(plan)} y2={y(plan)} />
      <text class="tick" x={W - PAD.r} y={y(plan) - 4} text-anchor="end">
        Plan {money(plan)}
      </text>
      <polyline class="line" points={points.map((pt, i) => `${x(i)},${y(pt.usd)}`).join(" ")} />
      {points.map((pt, i) => (
        <g>
          <circle class="dot" cx={x(i)} cy={y(pt.usd)} r="2.5">
            <title>{`${dayLabel(pt.day)}: ${money(pt.usd)}`}</title>
          </circle>
          {i % every === 0 && (
            <text class="tick" x={x(i)} y={H - 6} text-anchor="middle">
              {dayLabel(pt.day)}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
