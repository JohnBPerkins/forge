/**
 * Recording what a run uses: one `spend` row per model call, every
 * rate-limit reading in `limits`, and the agent tool's own cost report.
 */
import type { RateLimitReading, RateWindow } from "../agents/adapter";
import type { Db } from "./db";
import { apiCost, costWith, HIGHEST_PRICE, type TokenUsage } from "./pricing";

export interface SpendContext {
  project: string;
  ticketId: number;
  runId: number;
  stage: string;
}

interface Call {
  rowId: number;
  estimate: number;
}

export class SpendRecorder {
  private readonly calls = new Map<string, Call>();
  private unpricedCalls = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly ctx: SpendContext,
  ) {}

  /** Record a call, or update it when the same call is reported again. */
  usage(messageId: string, model: string, u: TokenUsage, at: Date = new Date()): void {
    const cost = apiCost(model, u);
    // A model the price table doesn't know counts at the highest rates against the limit.
    const estimate = cost ?? costWith(HIGHEST_PRICE, u);
    if (cost === null) this.unpricedCalls.add(messageId);
    const tokens = [u.input, u.output, u.cacheWrite5m + u.cacheWrite1h, u.cacheRead] as const;

    const known = this.calls.get(messageId);
    if (known !== undefined) {
      this.db.run(
        `UPDATE spend SET input_tokens = ?, output_tokens = ?, cache_write_tokens = ?, cache_read_tokens = ?, api_cost_usd = ? WHERE id = ?`,
        [...tokens, cost, known.rowId],
      );
      known.estimate = estimate;
      return;
    }
    const row = this.db
      .query<{ id: number }, [string, string, number, number, string, string, string, number, number, number, number, number | null]>(
        `INSERT INTO spend (at, project, ticket_id, run_id, stage, model, message_id,
           input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, api_cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(at.toISOString(), this.ctx.project, this.ctx.ticketId, this.ctx.runId, this.ctx.stage, model, messageId, ...tokens, cost) as {
      id: number;
    };
    this.calls.set(messageId, { rowId: row.id, estimate });
  }

  /** Spend so far by Forge's own count: API-equivalent USD, unknown models at the highest rates. */
  get totalUsd(): number {
    let sum = 0;
    for (const c of this.calls.values()) sum += c.estimate;
    return sum;
  }

  get callCount(): number {
    return this.calls.size;
  }

  get unpriced(): number {
    return this.unpricedCalls.size;
  }
}

const iso = (epochSeconds: number | null | undefined): string | null =>
  typeof epochSeconds === "number" ? new Date(epochSeconds * 1000).toISOString() : null;

export function recordLimits(db: Db, runId: number | null, r: RateLimitReading, at: Date = new Date()): void {
  const w = (x: RateWindow | null) => [x?.utilization ?? null, iso(x?.resetsAt)] as const;
  db.run(
    `INSERT INTO limits (at, run_id, status, five_hour_utilization, five_hour_resets_at,
       seven_day_utilization, seven_day_resets_at, raw)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [at.toISOString(), runId, r.status, ...w(r.fiveHour), ...w(r.sevenDay), JSON.stringify(r.raw)],
  );
}

export function setReportedCost(db: Db, runId: number, usd: number): void {
  db.run("UPDATE runs SET reported_cost_usd = ? WHERE id = ?", [usd, runId]);
}
