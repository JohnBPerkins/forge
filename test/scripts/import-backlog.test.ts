import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseBacklog } from "../../scripts/import-backlog";

test("each section is an item, each deferred-table row is its own, and the picked-up record is skipped", () => {
  const items = parseBacklog(`# Backlog

Intro.

## Picked up on 2026-12-05

| Item | Where it went |
| --- | --- |
| 1. Focus queue | Phase 4 |

## 4. Code viewer

- Browse any repo.

## 11. Deferred from the plan

| Item | Why it waits | Revisit when |
| --- | --- | --- |
| Auto-merge | Needs trust | Review load grows |
| A name | Working name | Before anyone else uses it |
`);
  expect(items).toEqual([
    { text: "Code viewer\n\n- Browse any repo.", why: null },
    { text: "Auto-merge", why: "Why it waits: Needs trust. Revisit when: Review load grows." },
    { text: "A name", why: "Why it waits: Working name. Revisit when: Before anyone else uses it." },
  ]);
});

test("the repo's own backlog file parses", () => {
  const items = parseBacklog(readFileSync(join(import.meta.dir, "../../docs/backlog.md"), "utf8"));
  expect(items.length).toBeGreaterThan(5);
  expect(items.some((i) => i.text.startsWith("Formal verification"))).toBe(true);
  expect(items.every((i) => !i.text.startsWith("Focus queue"))).toBe(true);
});
