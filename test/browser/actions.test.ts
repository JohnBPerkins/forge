/**
 * The owner's main actions, clicked through in a real browser (Phase 4 task
 * 13): approve, send back, stop a run, replace a key, and reject only after
 * confirming. Each ends with every page check passing.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../../src/core/paths";
import { getTicket } from "../../src/core/tickets";
import { BROWSER, checkPage, closeBrowser, openApp, stateOf, type App } from "./harness";

const PASS = "browser-test-passphrase";
const T = 60_000;

/** Set a passphrase and sign in again, as the owner, so steps that ask for it go straight through. */
async function signedIn(app: App) {
  const h = { "X-Forge-Request": "1", "Content-Type": "application/json" };
  await fetch(`${app.forge.url}/api/access/passphrase`, { method: "PUT", headers: h, body: JSON.stringify({ next: PASS }) });
  await fetch(`${app.forge.url}/api/access/sign-in`, { method: "POST", headers: h, body: JSON.stringify({ passphrase: PASS }) });
}

/** Wait for the server to say so: an action's request may still be on its way. */
async function until(app: App, ok: () => boolean) {
  for (let i = 0; i < 50 && !ok(); i++) await app.page.waitForTimeout(100);
  expect(ok()).toBe(true);
}

async function openItem(app: App, view: string, title: string) {
  await app.page.getByRole("navigation", { name: "Sidebar" }).getByRole("button", { name: new RegExp(`^${view}`) }).click();
  await app.page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
}

describe.skipIf(!BROWSER)("the owner's actions in the browser", () => {
  afterAll(closeBrowser);

  test(
    "approve: connect your GitHub account, then approve the PR as yourself",
    async () => {
      const app = await openApp();
      try {
        await signedIn(app);
        const { page } = app;
        await page.getByRole("button", { name: /^Settings/ }).click();
        await page.getByRole("tab", { name: "Access" }).click();
        await page.getByRole("button", { name: "Connect" }).click();
        await page.getByText("DEMO-CODE").waitFor();
        await page.getByText("Connected as you").waitFor({ timeout: 10_000 });
        await openItem(app, "Needs you", "Add an RSS feed");
        await page.locator(".diff-file").first().waitFor();
        await page.getByRole("button", { name: "Approve", exact: true }).click();
        await page.getByText(/You approved it in Forge/).waitFor();
        expect(app.forge.github.ownerReviews.map((r) => [r.review.event, r.as])).toEqual([["APPROVE", "owner"]]);
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "send back: a comment on a line, by keyboard, reaches the next agent's note",
    async () => {
      const app = await openApp();
      try {
        const { page } = app;
        await openItem(app, "Needs you", "Add an RSS feed");
        // Tab to the first file's line numbers, move down two lines, and pick it with Enter.
        const first = page.locator(".diff-file").first().locator(".ln-btn").first();
        await first.focus();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        await page.keyboard.type("Make SITE come from the config.");
        await page.keyboard.press("ControlOrMeta+Enter");
        await page.getByRole("button", { name: "Send back (1)" }).click();
        await until(app, () => stateOf(app, app.forge.ids.shipped) === "queued");
        expect(getTicket(app.forge.db, app.forge.ids.shipped)!.note).toContain("- site/src/feed.ts, line 3: Make SITE come from the config.");
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "comments: GitHub's show on their lines and under On GitHub; yours survive a reload until sent",
    async () => {
      const app = await openApp();
      try {
        const { page } = app;
        await openItem(app, "Needs you", "Add an RSS feed");
        // GitHub's thread on src/feed.ts line 7, and what has no line shown here.
        const thread = page.locator(".comment-row .gh-thread", { hasText: "Should the feed be capped at 20?" });
        await thread.waitFor();
        expect(await thread.innerText()).toContain("Yes, readers only fetch the latest.");
        const on = page.locator(".gh-block");
        expect(await on.innerText()).toContain("Looks close; one question on the cap.");
        expect(await on.innerText()).toContain("Checking this tonight.");
        expect(await on.innerText()).toContain("src/posts.ts · outdated");

        // Your comment, then a reload: it's still there, not sent.
        await page.locator(".diff-file").first().getByRole("button", { name: "Comment on line 2" }).click();
        await page.keyboard.type("Name it FEED_LIMIT.");
        await page.getByRole("button", { name: "Add comment" }).click();
        await page.getByText("Name it FEED_LIMIT.").waitFor();
        await page.reload();
        await page.waitForLoadState("networkidle");
        await openItem(app, "Needs you", "Add an RSS feed");
        await page.locator(".comment", { hasText: "Name it FEED_LIMIT." }).getByText("Not sent").waitFor();

        await page.getByRole("button", { name: "Send back (1)" }).click();
        await until(app, () => stateOf(app, app.forge.ids.shipped) === "queued");
        expect(app.forge.github.ownerReviews[0]!.review.comments).toEqual([{ path: "src/feed.ts", line: 2, side: "RIGHT", body: "Name it FEED_LIMIT." }]);
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "stop a run: the ticket comes back to Needs you",
    async () => {
      const app = await openApp();
      try {
        await openItem(app, "Work", "Show each check on one line");
        await app.page.getByRole("button", { name: "Stop", exact: true }).click();
        await until(app, () => stateOf(app, app.forge.ids.running) === "needs_you");
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "an epic's ticket links open each ticket where it lives; Back and reloading keep your place",
    async () => {
      const app = await openApp();
      try {
        const { page } = app;
        await page.getByRole("navigation", { name: "Sidebar" }).getByRole("button", { name: /^Epics/ }).click();
        await page.getByRole("button", { name: /^All$/ }).click();
        await page.getByRole("button", { name: /^Readable check results/ }).click();
        await page.getByText("2 of 3 finished").first().waitFor();
        // A parked ticket opens in Work's backlog; a finished one in History.
        await page.locator(".waves").getByRole("link", { name: "#13" }).click();
        await page.getByRole("heading", { name: "Document check results" }).waitFor();
        expect(page.url()).toContain("#/work?show=backlog&t=13");
        await page.goBack();
        await page.locator(".waves").getByRole("link", { name: "#11" }).click();
        await page.getByRole("heading", { name: "Store each check's result" }).waitFor();
        expect(page.url()).toContain("#/history?t=11");
        await page.reload();
        await page.getByRole("heading", { name: "Store each check's result" }).waitFor();
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "plan an epic from quick entry, and edit a queued ticket: what it reads and what it starts after",
    async () => {
      const app = await openApp();
      try {
        const { page, forge } = app;
        const row = (title: string) => forge.db.query<{ id: number; type: string; state: string; depends_on: string; body: string }, [string]>("SELECT * FROM tickets WHERE title = ?").get(title);
        await page.getByRole("navigation", { name: "Sidebar" }).getByRole("button", { name: /^Work/ }).click();
        await page.getByRole("button", { name: "New ticket" }).click();
        await page.getByRole("textbox", { name: "New ticket" }).fill("Dark mode for the docs\nEvery docs page, following the reader's setting.");
        await page.getByLabel("Project").selectOption("site");
        await page.getByLabel("Add as").selectOption("epic");
        await page.getByRole("button", { name: "Plan it" }).click();
        await until(app, () => row("Dark mode for the docs")?.type === "epic" && row("Dark mode for the docs")?.state === "queued");

        const ticket = forge.ids.queued[0]!;
        await page.getByRole("button", { name: /^Remove the stopgap CLI commands/ }).click();
        await page.locator(".toolbar").getByRole("button", { name: "Edit", exact: true }).click();
        await page.getByLabel("What the agent reads").fill("Delete forge tickets and forge stop; the app does both.");
        await page.getByLabel("Starts after").fill("#abc");
        await page.getByRole("button", { name: "Save" }).click();
        await page.getByText("ticket numbers only").waitFor();
        await page.getByLabel("Starts after").fill(`#${forge.ids.running}`);
        await page.getByRole("button", { name: "Save" }).click();
        await until(app, () => row("Remove the stopgap CLI commands")?.depends_on === `[${forge.ids.running}]`);
        expect(row("Remove the stopgap CLI commands")?.body).toBe("Delete forge tickets and forge stop; the app does both.");
        await page.getByText(`Waiting for #${forge.ids.running}`).waitFor();
        expect(ticket).toBe(row("Remove the stopgap CLI commands")!.id);
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "replace a key: it asks you to sign in again, saves the key, and never shows it",
    async () => {
      const app = await openApp();
      try {
        await signedIn(app);
        const { page } = app;
        await page.getByRole("button", { name: /^Settings/ }).click();
        await page.getByRole("tab", { name: "Keys" }).click();
        const row = page.locator(".key-line", { hasText: "CI token" });
        await row.getByRole("button", { name: /Add|Replace/ }).click();
        const value = ["test", "ci", "token", "WXYZ"].join("-");
        await page.getByLabel("New CI token key").fill(value);
        await page.getByRole("button", { name: "Save" }).click();
        await page.getByText(/WXYZ/).waitFor();
        expect(readFileSync(join(paths(app.forge.home).secrets, "ci-token"), "utf8").trim()).toBe(value);
        expect(await page.content()).not.toContain(value);
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "reject asks first: nothing changes until you confirm",
    async () => {
      const app = await openApp();
      try {
        const { page } = app;
        const id = app.forge.ids.failing;
        await openItem(app, "Needs you", "Fix the flaky drain test");
        await page.getByRole("button", { name: "Reject", exact: true }).click();
        await page.getByRole("alertdialog").waitFor();
        expect(stateOf(app, id)).toBe("needs_you");
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Reject", exact: true }).waitFor();
        expect(stateOf(app, id)).toBe("needs_you");
        await page.getByRole("button", { name: "Reject", exact: true }).click();
        // Confirm has the focus: Enter confirms.
        await page.keyboard.press("Enter");
        await until(app, () => stateOf(app, id) === "closed");
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );

  test(
    "create a project for an idea: name it, Forge makes the repo, and the idea goes to planning",
    async () => {
      const app = await openApp();
      try {
        await signedIn(app);
        const { page } = app;
        // The stand-in sign-in: the repo is made as you.
        await page.getByRole("button", { name: /^Settings/ }).click();
        await page.getByRole("tab", { name: "Access" }).click();
        await page.getByRole("button", { name: "Connect" }).click();
        await page.getByText("Connected as you").waitFor({ timeout: 10_000 });
        await openItem(app, "Needs you", "Email each new post");
        await page.getByRole("button", { name: "Create project…" }).click();
        const name = page.getByLabel("New repo and project");
        expect(await name.inputValue()).toBe("newsletter");
        await name.fill("news-letter");
        await page.keyboard.press("Enter");
        await until(app, () => stateOf(app, app.forge.ids.idea) === "queued");
        expect(app.forge.madeRepos).toEqual(["you/news-letter"]);
        expect(getTicket(app.forge.db, app.forge.ids.idea)).toMatchObject({ type: "epic", project: "news-letter" });
        await checkPage(app);
      } finally {
        await app.close();
      }
    },
    T,
  );
});
