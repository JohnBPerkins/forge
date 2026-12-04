/** Small formatters shared by the PR body, the audit log and the app. */

/** A duration as people read it: "0.4 s", "12 s", "3 min 5 s", "1 h 2 min". */
export function duration(ms: number): string {
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)} s`;
  if (s < 60) return `${Math.round(s)} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min ${Math.round(s % 60)} s`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

export const usd = (n: number): string => `$${n.toFixed(2)}`;
