/**
 * API-equivalent cost of a model call, from Anthropic's first-party price list.
 * On a subscription nothing is billed per token; this is what the same work
 * would cost on an API key, which is what spend limits and the Usage screen count.
 *
 * Source: https://platform.claude.com/docs/en/about-claude/pricing
 */
export const PRICES_CHECKED = "2026-12-05";

/** USD per million tokens. */
export interface Price {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

/** Token counts for one model call, as Claude Code reports them. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  /** Fast mode: the same model at twice the price. */
  fast: boolean;
  /** US-only inference (`inference_geo: "us"`): 1.1x. */
  usOnly: boolean;
}

const p = (input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number): Price => ({
  input,
  cacheWrite5m,
  cacheWrite1h,
  cacheRead,
  output,
});

const PRICES: Record<string, Price> = {
  "claude-fable-5-2": p(8, 10, 16, 0.2, 40),
  "claude-mythos-5-2": p(8, 10, 16, 0.2, 40),
  "claude-fable-5-1": p(10, 12.5, 20, 0.25, 50),
  "claude-mythos-5-1": p(10, 12.5, 20, 0.25, 50),
  "claude-fable-5": p(10, 12.5, 20, 1, 50),
  "claude-mythos-5": p(10, 12.5, 20, 1, 50),
  "claude-opus-5-5": p(4, 5, 8, 0.2, 20),
  "claude-opus-5": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-8": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-7": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-6": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-5": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-1": p(15, 18.75, 30, 1.5, 75),
  "claude-opus-4": p(15, 18.75, 30, 1.5, 75),
  "claude-sonnet-5-5": p(2, 2.5, 4, 0.1, 10),
  "claude-sonnet-5": p(2, 2.5, 4, 0.2, 10),
  "claude-sonnet-4-6": p(3, 3.75, 6, 0.3, 15),
  "claude-sonnet-4-5": p(3, 3.75, 6, 0.3, 15),
  "claude-sonnet-4": p(3, 3.75, 6, 0.3, 15),
  "claude-haiku-5-5": p(0.1, 0.125, 0.2, 0.01, 0.5),
  "claude-haiku-4-5": p(1, 1.25, 2, 0.1, 5),
};

/** Haiku 5.5 prices a call whose prompt is over 100,000 tokens (cache reads and writes included) at these rates. */
const LONG_PROMPT: Record<string, { over: number; price: Price }> = {
  "claude-haiku-5-5": { over: 100_000, price: p(0.5, 0.625, 1, 0.05, 2.5) },
};

/** The highest rates in the table, for counting a model the table doesn't know against a spend limit. */
export const HIGHEST_PRICE: Price = p(15, 18.75, 30, 1.5, 75);

/** `claude-sonnet-4-5-20250929` and `claude-opus-5-5[1m]` → their table names. */
function normalise(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
}

export function priceFor(model: string, usage?: TokenUsage): Price | null {
  const name = normalise(model);
  const base = PRICES[name];
  if (base === undefined) return null;
  const long = LONG_PROMPT[name];
  if (long !== undefined && usage !== undefined && promptTokens(usage) > long.over) return long.price;
  return base;
}

function promptTokens(u: TokenUsage): number {
  return u.input + u.cacheWrite5m + u.cacheWrite1h + u.cacheRead;
}

export function costWith(price: Price, u: TokenUsage): number {
  const base =
    (u.input * price.input +
      u.cacheWrite5m * price.cacheWrite5m +
      u.cacheWrite1h * price.cacheWrite1h +
      u.cacheRead * price.cacheRead +
      u.output * price.output) /
    1_000_000;
  return base * (u.fast ? 2 : 1) * (u.usOnly ? 1.1 : 1);
}

/** API-equivalent USD for one call, or null when the model isn't in the table. */
export function apiCost(model: string, u: TokenUsage): number | null {
  const price = priceFor(model, u);
  return price === null ? null : costWith(price, u);
}
