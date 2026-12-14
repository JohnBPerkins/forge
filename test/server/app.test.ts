import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { openState } from "../../src/core/db";
import { startAdminServer, type AdminServer } from "../../src/server/admin";
import { tempDir } from "../helpers";

/** Fetch the app's page and every script and stylesheet it links. */
async function loadApp(base: string): Promise<{ html: string; assets: { path: string; type: string | null; size: number }[] }> {
  const page = await fetch(`${base}/`);
  expect(page.status).toBe(200);
  const html = await page.text();
  const paths = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1] as string);
  const assets = [];
  for (const path of paths) {
    const r = await fetch(`${base}${path}`);
    expect(r.status, path).toBe(200);
    assets.push({ path, type: r.headers.get("Content-Type"), size: (await r.arrayBuffer()).byteLength });
  }
  return { html, assets };
}

describe("the app", () => {
  let server: AdminServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  test("is served at / with its script and stylesheet, without an owner identity", async () => {
    const home = tempDir();
    server = startAdminServer({ db: openState(home), home, owners: [], sandboxes: 1 }, 0);
    const { html, assets } = await loadApp(server.url);
    expect(html).toContain('<div id="root">');
    expect(assets.some((a) => a.type?.startsWith("text/javascript"))).toBe(true);
    expect(assets.some((a) => a.type?.startsWith("text/css"))).toBe(true);
    // The data behind it still needs an owner.
    expect((await fetch(`${server.url}/api/tickets`)).status).toBe(403);
  });

  test("a compiled binary serves it with no files beside it", async () => {
    const dir = tempDir();
    const bin = join(dir, "serve-app");
    const build = Bun.spawnSync(["bun", "build", "--compile", "--minify", join(import.meta.dir, "../fixtures/serve-app.ts"), "--outfile", bin]);
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    expect(readdirSync(dir)).toEqual(["serve-app"]);

    const state = tempDir();
    const proc = Bun.spawn([bin, state], { cwd: dir, stdout: "pipe", stderr: "inherit" });
    try {
      const reader = proc.stdout.getReader();
      const { value } = await reader.read();
      const url = new TextDecoder().decode(value).trim();
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const { html, assets } = await loadApp(url);
      expect(html).toContain('<div id="root">');
      const js = assets.filter((a) => a.type?.startsWith("text/javascript"));
      expect(js.length).toBeGreaterThan(0);
      const total = assets.reduce((n, a) => n + a.size, 0);
      console.log(`app bundle: ${assets.map((a) => `${a.path} ${a.size} B`).join(", ")}; ${total} B in all`);
      // Keep the bundle small: Preact and the app, not a framework the size of the server.
      // Raised from 100 KB in Phase 4 task 8, for the app's own new screens (Settings, focus mode, artifacts, Schedules), with no new dependency.
      // Raised to 200 KB for the code viewer (Ticket 8): browse, search, navigation and Forge-aware blame, with no new dependency.
      expect(total).toBeLessThan(200_000);
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 60_000);
});
