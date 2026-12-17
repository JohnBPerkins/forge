/**
 * A plan's shape: the waves its tickets run in, worked out by Forge rather
 * than taken from the planner. A wave is the tickets that can run at once:
 * everything they depend on is in earlier waves, and no two of them share a
 * path (the scheduler never runs two writers whose paths overlap). There is no
 * limit on agents here, so the number of waves is the fewest the plan allows.
 *
 * Each wave costs a full run (agent, checks, review) before the next can
 * start, so fewer waves means the epic lands sooner.
 */
import type { PlannedTicket } from "./result";
import { overlappingPaths } from "./scheduler";

export interface PlanShape {
  /** Ticket keys, wave by wave, in plan order within a wave. */
  waves: string[][];
  /** Pairs that don't depend on each other but share paths, so they can't run at once. */
  clashes: { a: string; b: string; paths: string[] }[];
}

type Shaped = Pick<PlannedTicket, "key" | "paths" | "depends_on">;

export function planShape(plan: Shaped[]): PlanShape {
  // Everything each ticket comes after, directly or not. A plan has no cycles (result.ts refuses them).
  const after = new Map<string, Set<string>>();
  const ancestors = (key: string): Set<string> => {
    let all = after.get(key);
    if (all !== undefined) return all;
    all = new Set<string>();
    for (const d of plan.find((c) => c.key === key)?.depends_on ?? []) {
      all.add(d);
      for (const x of ancestors(d)) all.add(x);
    }
    after.set(key, all);
    return all;
  };

  const clashes: PlanShape["clashes"] = [];
  plan.forEach((a, i) => {
    for (const b of plan.slice(i + 1)) {
      if (ancestors(a.key).has(b.key) || ancestors(b.key).has(a.key)) continue;
      const paths = overlappingPaths(a.paths, b.paths);
      if (paths.length > 0) clashes.push({ a: a.key, b: b.key, paths });
    }
  });

  const waves: string[][] = [];
  const placed = new Set<string>();
  while (placed.size < plan.length) {
    const wave: Shaped[] = [];
    for (const c of plan) {
      if (placed.has(c.key) || !c.depends_on.every((d) => placed.has(d))) continue;
      if (wave.some((w) => overlappingPaths(w.paths, c.paths).length > 0)) continue;
      wave.push(c);
    }
    for (const c of wave) placed.add(c.key);
    waves.push(wave.map((c) => c.key));
  }
  return { waves, clashes };
}

/** The shape in a few lines, for the plan reviewer and the planner's next attempt. */
export function renderShape(plan: Shaped[], shape: PlanShape = planShape(plan)): string {
  const lines = [`## The plan's shape, worked out by Forge`, "", `${plan.length} ${plan.length === 1 ? "ticket" : "tickets"} in ${shape.waves.length} ${shape.waves.length === 1 ? "wave" : "waves"}. Each wave waits for the one before it to finish.`, ""];
  shape.waves.forEach((w, i) => lines.push(`- Wave ${i + 1}: ${w.join(", ")}`));
  if (shape.clashes.length > 0) {
    lines.push("", "These don't depend on each other but share files, so they can't run at the same time:", "");
    for (const c of shape.clashes) lines.push(`- ${c.a} and ${c.b}: ${c.paths.map((p) => `\`${p}\``).join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}
