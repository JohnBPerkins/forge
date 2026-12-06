import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimNext } from "../../src/core/loop";
import { loadManifest, type Manifest } from "../../src/core/manifest";
import { paths } from "../../src/core/paths";
import { checkPassphrase, sandboxesAtOnce, setPassphrase, setSandboxesAtOnce } from "../../src/core/settings";
import { addTicket, transition } from "../../src/core/tickets";
import { fileCredentials } from "../../src/git/credentials";
import { adminHandler, OWNER_HEADER, WRITE_HEADER } from "../../src/server/admin";
import { loosens, StepUp } from "../../src/server/step-up";
import { makeToyForge } from "../fixtures";

const OWNER = "owner@example.com";
const PASS = "correct horse battery";

async function settings(token_source: "file" | "github-app" = "file") {
  const forge = await makeToyForge();
  let clock = new Date("2026-12-10T12:00:00.000Z");
  const handle = adminHandler({ db: forge.db, home: forge.home, owners: [OWNER], sandboxes: 3, token_source, now: () => clock });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await handle(
      new Request(`http://forge.example.ts.net${path}`, {
        method,
        headers: { [OWNER_HEADER]: OWNER, ...(method !== "GET" && { [WRITE_HEADER]: "1", "Content-Type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    const text = await r.text();
    return { status: r.status, body: JSON.parse(text) as Record<string, unknown>, text };
  };
  const signIn = async () => {
    await call("PUT", "/api/access/passphrase", { next: PASS });
    return call("POST", "/api/access/sign-in", { passphrase: PASS });
  };
  return { forge, call, signIn, later: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
}

describe("Settings: keys", () => {
  test("a key is replaced in place, written mode 600, and never read back through the API", async () => {
    const s = await settings();
    const file = join(paths(s.forge.home).secrets, "github-token");
    writeFileSync(file, "ghp_oldtokenAAAA1111\n", { mode: 0o600 });
    const secret = ["gh", "p_", "NewSecretToken9999ZZ7f3a"].join("");
    await s.signIn();
    const r = await s.call("PUT", "/api/keys/github-token", { value: secret });
    expect(r.status).toBe(200);
    expect(r.body.key).toMatchObject({ name: "github-token", set: true, tail: "7f3a" });
    expect(readFileSync(file, "utf8")).toBe(`${secret}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // No answer anywhere holds the key itself.
    const listed = await s.call("GET", "/api/settings");
    expect(r.text).not.toContain(secret);
    expect(listed.text).not.toContain(secret);
    expect((listed.body.keys as { name: string; tail: string | null }[]).find((k) => k.name === "github-token")?.tail).toBe("7f3a");
    expect((await s.call("GET", "/api/keys/github-token")).status).toBe(405);
  });

  test("replacing a key needs signing in again, a known key name, and a key that looks right", async () => {
    const s = await settings("github-app");
    expect((await s.call("PUT", "/api/keys/github-app.pem", { value: "x" })).status).toBe(428);
    await s.signIn();
    expect((await s.call("PUT", "/api/keys/..%2Fconfig.yaml", { value: "x" })).body.error).toContain("isn't a key this machine uses");
    expect((await s.call("PUT", "/api/keys/github-app.pem", { value: "not a pem" })).body.error).toContain("isn't a private key");
    expect((await s.call("PUT", "/api/keys/ci-token", { value: "two words" })).body.error).toContain("one line with no spaces");
    expect((await s.call("PUT", "/api/keys/github-app.pem", { value: "-----BEGIN PRIVATE KEY-----\nMIIabcdWXYZ\n-----END PRIVATE KEY-----" })).body.key).toMatchObject({ tail: "WXYZ" });
  });

  test("a token replaced on disk is used from the next request, without a restart", async () => {
    const s = await settings();
    const file = join(paths(s.forge.home).secrets, "github-token");
    writeFileSync(file, "first\n", { mode: 0o600 });
    chmodSync(file, 0o600);
    const creds = fileCredentials(s.forge.home);
    expect(await creds.token("you/site")).toBe("first");
    writeFileSync(file, "second\n", { mode: 0o600 });
    expect(await creds.token("you/site")).toBe("second");
  });
});

describe("Settings: signing in again", () => {
  test("raising sandboxes at once asks for sign-in; lowering doesn't; the loop uses the setting", async () => {
    const s = await settings();
    expect((await s.call("PUT", "/api/settings/sandboxes", { n: 5 })).body).toEqual({ error: "Raising sandboxes at once needs you to sign in again", sign_in_again: true });
    expect((await s.call("PUT", "/api/settings/sandboxes", { n: 1 })).body).toEqual({ sandboxes: 1 });
    expect(sandboxesAtOnce(s.forge.db, 3)).toBe(1);
    // With one slot and the toy ticket running, nothing more is claimed.
    addTicket(s.forge.db, { project: "toy", title: "another" });
    expect(claimNext(s.forge.db, s.forge.config, () => 5)).toBeNull();
    expect((await s.signIn()).status).toBe(200);
    expect((await s.call("PUT", "/api/settings/sandboxes", { n: 5 })).body).toEqual({ sandboxes: 5 });
    expect(claimNext(s.forge.db, s.forge.config, () => 5)?.title).toBe("another");
  });

  test("a sign-in lasts five minutes", async () => {
    const s = await settings();
    await s.signIn();
    expect((await s.call("GET", "/api/settings")).body.access).toMatchObject({ passphrase_set: true, signed_in_until: "2026-12-10T12:05:00.000Z" });
    s.later(5 * 60_000 + 1);
    expect((await s.call("PUT", "/api/settings/sandboxes", { n: 6 })).status).toBe(428);
  });

  test("approving a plan that grants hosts or CI asks for sign-in", async () => {
    const s = await settings();
    transition(s.forge.db, s.forge.ticketId, "needs_you");
    const epic = addTicket(s.forge.db, { project: "toy", title: "Push" });
    const plan = [{ key: "a", title: "A", body: "", paths: ["site/a"], accept: null, depends_on: [], owner_step: null, hosts: [{ host: "registry.npmjs.org", why: "a dependency" }], ci: null }];
    s.forge.db.run("UPDATE tickets SET type = 'epic', state = 'needs_you', plan = ? WHERE id = ?", [JSON.stringify(plan), epic.id]);
    expect((await s.call("POST", `/api/tickets/${epic.id}/approve`, {})).status).toBe(428);
    await s.signIn();
    expect((await s.call("POST", `/api/tickets/${epic.id}/approve`, {})).status).toBe(200);
  });

  test("the passphrase is stored hashed, needs the old one to change, and wrong tries lock sign-in for a minute", async () => {
    const s = await settings();
    expect((await s.call("POST", "/api/access/sign-in", { passphrase: PASS })).status).toBe(409);
    expect((await s.call("PUT", "/api/access/passphrase", { next: "short" })).body.error).toContain("at least 10 characters");
    await s.call("PUT", "/api/access/passphrase", { next: PASS });
    expect(JSON.stringify(s.forge.db.query("SELECT value FROM settings").all())).not.toContain(PASS);
    expect((await s.call("PUT", "/api/access/passphrase", { next: "another long one", current: "wrong" })).body.error).toBe("the current passphrase is wrong");
    for (let i = 0; i < 5; i++) expect((await s.call("POST", "/api/access/sign-in", { passphrase: "nope nope nope" })).status).toBe(401);
    expect((await s.call("POST", "/api/access/sign-in", { passphrase: PASS })).status).toBe(429);
    s.later(61_000);
    expect((await s.call("POST", "/api/access/sign-in", { passphrase: PASS })).status).toBe(200);
  });

  test("checkPassphrase and StepUp on their own", async () => {
    const { db } = await makeToyForge();
    setPassphrase(db, PASS, null);
    expect(checkPassphrase(db, PASS)).toBe(true);
    expect(checkPassphrase(db, "something else")).toBe(false);
    const up = new StepUp();
    expect(() => up.require(OWNER, 0, "X")).toThrow("X needs you to sign in again");
    expect(up.attempt(OWNER, () => true, 0)).toBe(true);
    expect(() => up.require(OWNER, 1000, "X")).not.toThrow();
    expect(() => up.require("someone@else", 1000, "X")).toThrow();
    expect(() => setSandboxesAtOnce(db, 0)).toThrow("from 1 to 12");
  });
});

describe("what a manifest edit loosens", () => {
  test("raised limits, removed caps, wider access and weaker checks; tightening is free", async () => {
    const s = await settings();
    const m = loadManifest(s.forge.home, "toy");
    const edit = (f: (x: Manifest) => void) => {
      const next = structuredClone(m);
      f(next);
      return loosens(m, next);
    };
    expect(loosens(null, m)).toEqual(["a new project"]);
    expect(edit(() => {})).toEqual([]);
    expect(edit((x) => (x.limits.spend_per_run_usd = 0.5))).toEqual([]);
    expect(edit((x) => (x.limits.minutes_per_run = 99))).toEqual(["raises minutes_per_run"]);
    // Adding a daily cap tightens; taking one away is the biggest raise.
    expect(edit((x) => (x.limits.spend_per_day_usd = 5))).toEqual(m.limits.spend_per_day_usd === null ? [] : expect.any(Array));
    const capped = { ...m, limits: { ...m.limits, spend_per_day_usd: 5 } };
    expect(loosens(capped, { ...capped, limits: { ...capped.limits, spend_per_day_usd: null } })).toEqual(["raises spend_per_day_usd"]);
    expect(edit((x) => (x.egress = [...x.egress, "pypi.org"]))).toEqual(["lets sandboxes reach pypi.org"]);
    expect(edit((x) => (x.always_needs_you = []))).toEqual(m.always_needs_you.length === 0 ? [] : [expect.stringContaining("stops flagging")]);
    expect(edit((x) => (x.github_check = "warn"))).toEqual(["lets runs go ahead when the GitHub repo check fails"]);
    expect(edit((x) => (x.reviews = []))).toEqual(m.reviews.length === 0 ? [] : [expect.stringContaining("turns off")]);
  });
});
