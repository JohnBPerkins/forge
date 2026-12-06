#!/usr/bin/env bun
/**
 * A stand-in for the `sbx` CLI, for SbxRunner's unit tests. It records every
 * call in $FAKE_SBX_STATE/calls.jsonl and keeps sandboxes in sandboxes.json.
 * `exec` runs the command on the host in the -w folder with only the -e env.
 * Set FAKE_SBX_LOGGED_OUT=1 to make `ls` fail as if not signed in, and
 * FAKE_SBX_FAIL_POLICY=1 to make `policy` fail, FAKE_SBX_PULL_LIMIT=1 to make
 * `create` fail as Docker Hub's pull limit does. `policy ls` prints
 * $FAKE_SBX_POLICY_TABLE, or validator's deny-all table. `template load <tar>`
 * records the template its file name names (`forge-agent-<tag>.tar`), and
 * `template ls --json` lists those; FAKE_SBX_TEMPLATES=all starts with every
 * one Forge needs already loaded.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { TEMPLATES } from "../../src/runner/templates";

const state = process.env.FAKE_SBX_STATE as string;
const file = join(state, "sandboxes.json");
const load = (): Record<string, { mount: string }> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const save = (s: Record<string, { mount: string }>) => writeFileSync(file, JSON.stringify(s));

const args = process.argv.slice(2).filter((a) => a !== "--no-input");
appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify(args)}\n`);
const [cmd, ...rest] = args;

/** `sbx policy ls` on validator, 2026-12-03, after `sbx policy init deny-all`. */
const DENY_ALL_TABLE = `
  POLICY             SOURCE   APPLIES TO   SUMMARY
  default-deny-all   local    all          network: deny when no rule decides
  local-policy       local    all          filesystem read: 1 allow; filesystem write: 1 allow
`;

function fail(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

switch (cmd) {
  case "version":
    console.log("sbx fake");
    break;
  case "ls":
    if (process.env.FAKE_SBX_LOGGED_OUT === "1") fail("not logged in: run sbx login");
    console.log(JSON.stringify(Object.keys(load()).map((name) => ({ name }))));
    break;
  case "create": {
    if (process.env.FAKE_SBX_PULL_LIMIT === "1") {
      fail('error: resolve kits: kit "docker.io/sbx/shell:latest": fetch manifest: response status code 429: toomanyrequests: You have reached your pull rate limit');
    }
    const name = rest[rest.indexOf("--name") + 1] as string;
    const s = load();
    if (s[name] !== undefined) fail(`sandbox ${name} already exists`);
    s[name] = { mount: rest.at(-1) as string };
    save(s);
    break;
  }
  case "policy":
    if (process.env.FAKE_SBX_FAIL_POLICY === "1") fail("policy: invalid host");
    if (rest[0] === "ls") console.log(process.env.FAKE_SBX_POLICY_TABLE ?? DENY_ALL_TABLE);
    break;
  case "rm": {
    const name = rest.at(-1) as string;
    const s = load();
    if (s[name] === undefined) fail(`no sandbox ${name}`);
    delete s[name];
    save(s);
    break;
  }
  case "exec": {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
    let cwd = "";
    let i = 0;
    for (; i < rest.length; i++) {
      const a = rest[i] as string;
      if (a === "-w") cwd = rest[++i] as string;
      else if (a === "-u") i++; // the fake runs everything as the test's user
      else if (a === "-e") {
        const [k, ...v] = (rest[++i] as string).split("=");
        env[k as string] = v.join("=");
      } else break;
    }
    const name = rest[i] as string;
    if (load()[name] === undefined) fail(`no sandbox ${name}`, 125);
    const argv = rest.slice(i + 2); // skip the name and "--"
    const p = Bun.spawnSync(argv, { cwd, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    process.exit(p.exitCode ?? 1);
  }
  case "secret": {
    // Keys by sandbox in secrets.json; a key arrives on stdin. `ls` prints what validator's sbx does (2026-12-06):
    // the subscription login as a machine-wide anthropic secret, and with FAKE_SBX_GLOBAL_ANTHROPIC=key a machine-wide API key.
    const sfile = join(state, "secrets.json");
    const secrets: Record<string, string> = existsSync(sfile) ? JSON.parse(readFileSync(sfile, "utf8")) : {};
    const sandbox = rest.includes("--sandbox") ? (rest[rest.indexOf("--sandbox") + 1] as string) : null;
    if (rest[0] === "ls") {
      const login = { scope: "global", type: "service", name: "anthropic", secret: "(oauth configured)" };
      const key = { scope: "global", type: "service", name: "anthropic", secret: "sk-ant-a...WXYZ" };
      console.log(JSON.stringify({ secrets: [process.env.FAKE_SBX_GLOBAL_ANTHROPIC === "key" ? key : login], custom_secrets: [], shadowed_services: [], env_only_count: 0 }, null, 2));
    }
    else if (rest[0] === "set") {
      if (sandbox === null) fail("fake sbx: Forge never sets a machine-wide secret");
      if (load()[sandbox] === undefined) fail(`no sandbox ${sandbox}`);
      secrets[sandbox] = readFileSync(0, "utf8").trim();
      writeFileSync(sfile, JSON.stringify(secrets));
    } else if (rest[0] === "rm") {
      if (sandbox === null || secrets[sandbox] === undefined) fail("no such secret");
      delete secrets[sandbox];
      writeFileSync(sfile, JSON.stringify(secrets));
    } else fail(`fake sbx: unknown secret command ${rest[0]}`);
    break;
  }
  case "template": {
    const tfile = join(state, "templates.json");
    const all = Object.values(TEMPLATES).map((t) => ({ repository: t.ref.split(":")[0], tag: t.ref.split(":")[1] }));
    const loaded: { repository: string; tag: string }[] = existsSync(tfile) ? JSON.parse(readFileSync(tfile, "utf8")) : process.env.FAKE_SBX_TEMPLATES === "all" ? all : [];
    if (rest[0] === "ls") console.log(JSON.stringify(loaded));
    else if (rest[0] === "load") {
      const tar = rest[1] as string;
      if (!existsSync(tar)) fail(`failed to open ${tar}`);
      const m = /^(.+)-([0-9a-f]{12})\.tar$/.exec(basename(tar));
      if (m === null) fail(`not a template tar: ${tar}`);
      writeFileSync(tfile, JSON.stringify([...loaded, { repository: `localhost/${m[1]}`, tag: m[2] }]));
    } else fail(`fake sbx: unknown template command ${rest[0]}`);
    break;
  }
  default:
    fail(`fake sbx: unknown command ${cmd}`);
}
