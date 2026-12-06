/**
 * Browser tests of Forge's app (Phase 4 task 13): a fresh sample Forge per
 * test, driven through Chromium by Playwright, with the checks every step
 * must pass.
 *
 * They need a browser, so they run only with FORGE_BROWSER=1 (CI's app job
 * sets it): `FORGE_BROWSER=1 bun test test/browser`. Install the browser
 * once with `bunx playwright install chromium`.
 */
import AxeBuilder from "@axe-core/playwright";
import { chromium, type Browser, type Page } from "playwright";
import { startSampleForge } from "../fixtures/sample-forge";

export const BROWSER = process.env.FORGE_BROWSER === "1";

/** The sizes the app must fit: a phone, a laptop and a wide screen. */
export const SIZES = {
  phone: { width: 390, height: 844 },
  laptop: { width: 1280, height: 800 },
  wide: { width: 1920, height: 1080 },
} as const;
export type Size = keyof typeof SIZES;

let shared: Browser | null = null;
export async function browser(): Promise<Browser> {
  shared ??= await chromium.launch();
  return shared;
}
export async function closeBrowser(): Promise<void> {
  await shared?.close();
  shared = null;
}

export interface App {
  page: Page;
  forge: Awaited<ReturnType<typeof startSampleForge>>;
  /** Console errors and uncaught exceptions since the page opened. */
  errors: string[];
  close: () => Promise<void>;
}

/** A fresh sample Forge and a page on it. `init` runs in the page before the app does (to plant a bug, say). */
export async function openApp(size: Size = "laptop", init?: string): Promise<App> {
  const forge = await startSampleForge();
  const context = await (await browser()).newContext({ viewport: SIZES[size] });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`uncaught: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  if (init !== undefined) await page.addInitScript(init);
  await page.goto(forge.url);
  await page.getByRole("navigation", { name: size === "phone" ? "Forge" : "Sidebar" }).waitFor();
  // The board and the first item's detail have loaded.
  await page.waitForLoadState("networkidle");
  return {
    page,
    forge,
    errors,
    close: async () => {
      await context.close();
      forge.server.stop(true);
    },
  };
}

/** A failed check: what broke, for the shrunk repro's message. */
export class CheckFailed extends Error {
  override name = "CheckFailed";
}

/** No console errors or uncaught exceptions. 4xx answers the app shows as errors are expected, so only 5xx counts. */
function noErrors(app: App): void {
  const real = app.errors.filter((e) => !/status of 4\d\d/.test(e));
  if (real.length > 0) throw new CheckFailed(`errors in the page: ${real.join(" | ")}`);
}

/** The counts in the navigation match what the server says, once the app has caught up: the sidebar's, or a phone's tabs. */
async function matchesServer(app: App): Promise<void> {
  const want = async (phone: boolean) => {
    const b = (await (await fetch(`${app.forge.url}/api/board`, { headers: { Accept: "application/json" } })).json()) as { items: { kind: string }[]; machine: { running: number } };
    const n = (k: string[]) => b.items.filter((i) => k.includes(i.kind)).length;
    // A phone's Running tab counts busy sandboxes.
    return phone ? { "Needs you": n(["needs_you", "pr"]), Running: b.machine.running } : { "Needs you": n(["needs_you", "pr"]), Running: n(["running"]), Queued: n(["queued"]), Backlog: n(["backlog"]) };
  };
  const shown = () =>
    app.page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("nav.phone-nav [role=tab]"));
      if (tabs.length > 0) return { phone: true, counts: Object.fromEntries(tabs.map((t) => [(t.textContent ?? "").replace(/\s*\d+$/, ""), Number(/(\d+)$/.exec(t.textContent ?? "")?.[1] ?? 0)])) };
      return {
        phone: false,
        counts: Object.fromEntries(
          Array.from(document.querySelectorAll<HTMLButtonElement>("nav.sidebar button.nav"))
            .map((b) => [b.querySelector(".label")?.textContent ?? "", Number(b.querySelector(".count")?.textContent || 0)] as const)
            .filter(([l]) => ["Needs you", "Running", "Queued", "Backlog"].includes(l)),
        ),
      };
    });
  let last = "";
  for (let i = 0; i < 20; i++) {
    const s = await shown();
    const w = await want(s.phone);
    if (JSON.stringify(w) === JSON.stringify(s.counts)) return;
    last = `the ${s.phone ? "phone's tabs show" : "sidebar shows"} ${JSON.stringify(s.counts)}, the server has ${JSON.stringify(w)}`;
    await app.page.waitForTimeout(150);
  }
  throw new CheckFailed(last);
}

/** Every control is reachable by keyboard: nothing clickable that Tab can't get to. */
async function keyboardReachable(app: App): Promise<void> {
  const bad = await app.page.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
      const s = getComputedStyle(el);
      if (s.cursor !== "pointer" || el.offsetParent === null) continue;
      // A pointer inside a control belongs to that control.
      if (el.closest("button, a[href], input, select, textarea, label, summary, [tabindex]") !== null) continue;
      out.push(`<${el.tagName.toLowerCase()} class="${el.className}">${(el.textContent ?? "").trim().slice(0, 30)}`);
    }
    // Controls taken out of the Tab order must be reachable another way: only the diff's line buttons are (arrow keys).
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("button[tabindex='-1'], a[tabindex='-1']"))) {
      if (!el.classList.contains("ln-btn")) out.push(`<${el.tagName.toLowerCase()}> out of the Tab order: ${(el.textContent ?? "").trim().slice(0, 30)}`);
    }
    return out;
  });
  if (bad.length > 0) throw new CheckFailed(`clickable but not reachable by keyboard: ${bad.slice(0, 5).join("; ")}`);
}

/** Nothing clipped: no sideways scrolling, and no text cut off without an ellipsis. */
async function notClipped(app: App): Promise<void> {
  const bad = await app.page.evaluate(() => {
    const out: string[] = [];
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) out.push(`the page scrolls sideways (${doc.scrollWidth} > ${doc.clientWidth})`);
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
      if (el.offsetParent === null || el.children.length > 0 || (el.textContent ?? "").trim() === "") continue;
      // Text for screen readers only is hidden in a 1px box on purpose.
      if (el.clientWidth <= 1 || el.classList.contains("sr-only")) continue;
      const s = getComputedStyle(el);
      const cut = (s.overflowX === "hidden" || s.overflowX === "clip") && s.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1;
      if (cut) out.push(`"${(el.textContent ?? "").trim().slice(0, 30)}" is cut off`);
    }
    return out;
  });
  if (bad.length > 0) throw new CheckFailed(`clipped at ${app.page.viewportSize()?.width}px: ${bad.slice(0, 5).join("; ")}`);
}

/** axe-core's WCAG A and AA rules. */
async function accessible(app: App): Promise<void> {
  const r = await new AxeBuilder({ page: app.page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  if (r.violations.length > 0) {
    throw new CheckFailed(`accessibility: ${r.violations.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes[0]?.target.join(" ")}`).join("; ")}`);
  }
}

/** Everything a step must leave true. axe is the slow one, so a caller can skip it on some steps. */
export async function checkPage(app: App, opts: { axe?: boolean } = {}): Promise<void> {
  noErrors(app);
  await matchesServer(app);
  await keyboardReachable(app);
  await notClipped(app);
  if (opts.axe !== false) await accessible(app);
  noErrors(app);
}

/** The state of a ticket on the server. */
export function stateOf(app: App, id: number): string {
  return app.forge.db.query<{ state: string }, [number]>("SELECT state FROM tickets WHERE id = ?").get(id)!.state;
}
