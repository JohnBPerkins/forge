/**
 * The contract between an agent run and Forge.
 *
 * Every run writes `.forge/result.json` in its workspace before exiting.
 * Forge reads it, but never trusts it on its own: checks still run on the host.
 */

export const RESULT_PATH = ".forge/result.json";

export type Outcome = "success" | "failed" | "needs_input";

export interface ProposedTicket {
  title: string;
  body: string;
}

export interface ForgeResult {
  version: 1;
  outcome: Outcome;
  /** Short summary for the PR description and the app. */
  summary: string;
  /** Follow-up work the agent suggests. Forge decides whether to create it. */
  proposed_tickets: ProposedTicket[];
  /** Anything the reviewer should know, e.g. what the agent couldn't finish. */
  notes?: string;
}

export type ParseResult =
  | { ok: true; value: ForgeResult }
  | { ok: false; errors: string[] };

const OUTCOMES: readonly Outcome[] = ["success", "failed", "needs_input"];
const ALLOWED_KEYS = new Set(["version", "outcome", "summary", "proposed_tickets", "notes"]);
const MAX_SUMMARY = 4000;
const MAX_PROPOSED = 10;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parse and validate the text of a result.json file. */
export function parseResult(text: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { ok: false, errors: [`not valid JSON: ${(e as Error).message}`] };
  }
  if (!isRecord(data)) return { ok: false, errors: ["must be a JSON object"] };

  const errors: string[] = [];

  for (const key of Object.keys(data)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`unknown field "${key}"`);
  }

  if (data.version !== 1) errors.push(`"version" must be 1`);

  if (typeof data.outcome !== "string" || !OUTCOMES.includes(data.outcome as Outcome)) {
    errors.push(`"outcome" must be one of ${OUTCOMES.join(", ")}`);
  }

  if (typeof data.summary !== "string" || data.summary.trim() === "") {
    errors.push(`"summary" must be a non-empty string`);
  } else if (data.summary.length > MAX_SUMMARY) {
    errors.push(`"summary" must be at most ${MAX_SUMMARY} characters`);
  }

  const proposed = data.proposed_tickets ?? [];
  if (!Array.isArray(proposed)) {
    errors.push(`"proposed_tickets" must be an array`);
  } else {
    if (proposed.length > MAX_PROPOSED) {
      errors.push(`"proposed_tickets" may hold at most ${MAX_PROPOSED} items`);
    }
    proposed.forEach((t, i) => {
      if (!isRecord(t) || typeof t.title !== "string" || t.title.trim() === "" || typeof t.body !== "string") {
        errors.push(`"proposed_tickets[${i}]" needs a non-empty "title" and a "body" string`);
      }
    });
  }

  if (data.notes !== undefined && typeof data.notes !== "string") {
    errors.push(`"notes" must be a string`);
  }

  if (errors.length > 0) return { ok: false, errors };

  const value: ForgeResult = {
    version: 1,
    outcome: data.outcome as Outcome,
    summary: (data.summary as string).trim(),
    proposed_tickets: (proposed as ProposedTicket[]).map((t) => ({ title: t.title.trim(), body: t.body })),
  };
  if (typeof data.notes === "string") value.notes = data.notes;
  return { ok: true, value };
}
