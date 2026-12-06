/**
 * Model-based property testing of Forge's app (Phase 4 task 13), with
 * fast-check's commands driving a real browser through Playwright.
 *
 * fast-check generates random sequences of the owner's real actions: moving
 * between views, opening an item, pressing an action's button, resizing the
 * window, pressing keys. After every step the page must pass checkPage (no
 * errors, the counts match the server, everything reachable by keyboard,
 * nothing clipped, axe passes), and an action that closes a ticket must have
 * asked first. A failing sequence is shrunk to the shortest one that still
 * fails, and printed as the steps to take.
 */
import fc from "fast-check";
import { checkPage, CheckFailed, openApp, SIZES, type App, type Size } from "./harness";

type Model = Record<string, never>;
interface Real {
  app: App;
  size: Size;
}
type Cmd = fc.AsyncCommand<Model, Real>;

const VIEWS = ["Needs you", "Running", "Queued", "Backlog", "Problems", "Usage", "Schedules", "Settings", "forge", "site"] as const;
const ACTIONS = ["Approve", "Send back", "Park", "Reject", "Promote", "Drop", "Run next", "Remove", "Stop", "Can't do", "Done", "Create project…"] as const;

/** Every ticket's state, to see what an action changed. */
const states = (r: Real) => new Map(r.app.forge.db.query<{ id: number; state: string }, []>("SELECT id, state FROM tickets").all().map((t) => [t.id, t.state]));

/** Let the app finish what a step started: its requests, and the render after them. */
async function settle(r: Real) {
  await r.app.page.waitForLoadState("networkidle").catch(() => {});
  await r.app.page.waitForTimeout(50);
}

async function after(r: Real, axe: boolean) {
  await settle(r);
  await checkPage(r.app, { axe });
}

class Nav implements Cmd {
  constructor(readonly view: (typeof VIEWS)[number], readonly axe: boolean) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    const p = r.app.page;
    if ((await p.locator("nav.phone-nav").count()) > 0) {
      const tab = p.locator("nav.phone-nav [role=tab]", { hasText: this.view });
      if ((await tab.count()) > 0) await tab.first().click();
      else {
        const value = this.view === "forge" || this.view === "site" ? `p:${this.view}` : this.view.toLowerCase().replace(" ", "_");
        const back = p.getByRole("button", { name: /^Back/ });
        if (await back.isVisible().catch(() => false)) await back.click();
        await p.getByRole("combobox", { name: "More" }).selectOption(value).catch(() => {});
      }
    } else {
      await p.getByRole("navigation", { name: "Sidebar" }).getByRole("button", { name: new RegExp(`^${this.view}\\b`) }).first().click();
    }
    await after(r, this.axe);
  }
  toString = () => `go to ${this.view}`;
}

class Open implements Cmd {
  constructor(readonly n: number, readonly axe: boolean) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    const rows = r.app.page.locator(".list .row:visible");
    const count = await rows.count();
    if (count === 0) return;
    await rows.nth(this.n % count).click();
    await after(r, this.axe);
  }
  toString = () => `open item ${this.n + 1} of the list`;
}

class Act implements Cmd {
  constructor(readonly label: (typeof ACTIONS)[number], readonly confirm: boolean, readonly axe: boolean) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    const p = r.app.page;
    const button = p.locator(".toolbar").getByRole("button", { name: this.label, exact: true });
    if ((await button.count()) === 0 || !(await button.first().isVisible()) || !(await button.first().isEnabled())) return;
    const before = states(r);
    await button.first().click();
    await settle(r);
    const asked = await p.getByRole("alertdialog").isVisible().catch(() => false);
    const closed = [...states(r)].filter(([id, s]) => s === "closed" && before.get(id) !== "closed");
    if (closed.length > 0) throw new CheckFailed(`"${this.label}" closed ticket ${closed.map(([id]) => `#${id}`).join(", ")} without asking first`);
    if (asked) {
      if ([...states(r)].some(([id, s]) => before.get(id) !== s)) throw new CheckFailed(`"${this.label}" changed something while it was still asking`);
      await (this.confirm ? p.getByRole("alertdialog").getByRole("button", { name: "Confirm" }).click() : p.keyboard.press("Escape"));
    }
    await after(r, this.axe);
  }
  toString = () => `press ${this.label}${this.confirm ? "" : " (then cancel if asked)"}`;
}

class Resize implements Cmd {
  constructor(readonly size: Size, readonly axe: boolean) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    r.size = this.size;
    await r.app.page.setViewportSize(SIZES[this.size]);
    await after(r, this.axe);
  }
  toString = () => `resize to ${this.size}`;
}

class Key implements Cmd {
  constructor(readonly key: string, readonly axe: boolean) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    // Not into a text field: typing there is the field's business.
    await r.app.page.locator("body").focus().catch(() => {});
    if (this.key !== "Tab") await r.app.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await r.app.page.keyboard.press(this.key);
    await after(r, this.axe);
  }
  toString = () => `press the ${this.key} key`;
}

/** Each step's command, weighted toward actions. axe runs on about one step in three, which keeps a run quick. */
export function commands(): fc.Arbitrary<Iterable<Cmd>>[] {
  const axe = fc.integer({ min: 0, max: 2 }).map((n) => n === 0);
  return [
    fc.tuple(fc.constantFrom(...VIEWS), axe).map(([v, a]) => new Nav(v, a)),
    fc.tuple(fc.nat(6), axe).map(([n, a]) => new Open(n, a)),
    fc.tuple(fc.constantFrom(...ACTIONS), fc.boolean(), axe).map(([l, c, a]) => new Act(l, c, a)),
    fc.tuple(fc.constantFrom(...ACTIONS), fc.boolean(), axe).map(([l, c, a]) => new Act(l, c, a)),
    fc.tuple(fc.constantFrom<Size>("phone", "laptop", "wide"), axe).map(([s, a]) => new Resize(s, a)),
    fc.tuple(fc.constantFrom("j", "k", "v", "Tab", "Escape"), axe).map(([k, a]) => new Key(k, a)),
  ] as unknown as fc.Arbitrary<Iterable<Cmd>>[];
}

export interface ModelRunOptions {
  runs: number;
  maxSteps: number;
  seed?: number;
  /** Run in the page before the app, to plant a bug. */
  init?: string;
}

/** The property: any sequence of steps, from a fresh Forge each time, passes every check. */
export function appProperty(o: ModelRunOptions) {
  return fc.asyncProperty(fc.commands(commands() as never, { maxCommands: o.maxSteps }), async (cmds) => {
    const app = await openApp("laptop", o.init);
    try {
      await fc.asyncModelRun(() => ({ model: {} as Model, real: { app, size: "laptop" as Size } }), cmds as Iterable<Cmd>);
    } finally {
      await app.close();
    }
  });
}

/** Run it: details of the run, with the shortest failing sequence if one failed. */
export function checkApp(o: ModelRunOptions) {
  return fc.check(appProperty(o), { numRuns: o.runs, ...(o.seed !== undefined && { seed: o.seed }), endOnFailure: false });
}
