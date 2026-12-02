import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli";
import { capture, tempDir } from "../helpers";

/** A temp FORGE_HOME after `forge init`, which provides the "example" project. */
async function initialized() {
  const root = tempDir();
  const env = { FORGE_HOME: join(root, ".forge") };
  expect(await main(["init"], capture(), env)).toBe(0);
  const run = async (...argv: string[]) => {
    const io = capture();
    const code = await main(argv, io, env);
    return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
  };
  return { root, run };
}

describe("forge ticket", () => {
  test("add, list and show round trip", async () => {
    const { root, run } = await initialized();
    const bodyFile = join(root, "body.md");
    writeFileSync(bodyFile, "Serve an RSS feed at /feed.xml.\n");

    const added = await run("ticket", "add", "example", "Add an RSS feed", "--body-file", bodyFile, "--accept", "bun test test/feed.test.ts");
    expect(added).toMatchObject({ code: 0, out: "added ticket 1 to example: Add an RSS feed" });
    expect((await run("ticket", "add", "example", "Fix footer")).code).toBe(0);

    const list = await run("ticket", "list");
    expect(list.code).toBe(0);
    expect(list.out.split("\n")).toEqual([
      "ID  STATE   PROJECT  TITLE",
      "1   queued  example  Add an RSS feed",
      "2   queued  example  Fix footer",
    ]);

    const show = await run("ticket", "show", "1");
    expect(show.code).toBe(0);
    expect(show.out).toContain("ticket 1: Add an RSS feed");
    expect(show.out).toContain("project: example");
    expect(show.out).toContain("state:   queued");
    expect(show.out).toContain("accept:  bun test test/feed.test.ts");
    expect(show.out).toContain("Serve an RSS feed at /feed.xml.");
  });

  test("list --state filters", async () => {
    const { run } = await initialized();
    await run("ticket", "add", "example", "One");
    expect((await run("ticket", "list", "--state", "queued")).out).toContain("One");
    expect((await run("ticket", "list", "--state", "done")).out).toBe("no done tickets");
    expect(await run("ticket", "list", "--state", "approved")).toMatchObject({ code: 1 });
  });

  test("list with no tickets says so", async () => {
    const { run } = await initialized();
    expect((await run("ticket", "list")).out).toBe("no tickets");
  });

  test("add refuses a project with no manifest", async () => {
    const { run } = await initialized();
    const r = await run("ticket", "add", "nope", "Title");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`no manifest for project "nope"`);
  });

  test("add needs a title, and an unquoted title is caught", async () => {
    const { run } = await initialized();
    expect((await run("ticket", "add", "example")).code).toBe(1);
    const r = await run("ticket", "add", "example", "Add", "RSS");
    expect(r.code).toBe(1);
    expect(r.err).toContain("quote the title");
  });

  test("an unreadable body file is an error, not an empty body", async () => {
    const { root, run } = await initialized();
    const r = await run("ticket", "add", "example", "T", "--body-file", join(root, "missing.md"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("--body-file");
    expect((await run("ticket", "list")).out).toBe("no tickets");
  });

  test("unknown options and subcommands print usage", async () => {
    const { run } = await initialized();
    const r = await run("ticket", "add", "example", "T", "--priority", "high");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Usage:");
    expect((await run("ticket", "close", "1")).err).toContain(`unknown subcommand "close"`);
  });

  test("show of a missing or malformed id fails", async () => {
    const { run } = await initialized();
    expect(await run("ticket", "show", "7")).toMatchObject({ code: 1, err: "forge ticket: no ticket 7" });
    expect((await run("ticket", "show", "abc")).code).toBe(1);
  });

  test("without forge init it says to run it", async () => {
    const env = { FORGE_HOME: join(tempDir(), ".forge") };
    const io = capture();
    expect(await main(["ticket", "list"], io, env)).toBe(1);
    expect(io.stderr.join("")).toContain(`run "forge init" first`);
  });
});
