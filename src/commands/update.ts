/**
 * `sudo forge update <tag>`: install a release from task 13 on this machine.
 *
 * 1. Download the platform's binary and SHA256SUMS from the GitHub release,
 *    and check the checksum. A mismatch changes nothing.
 * 2. Stop the service, which drains running work for up to 30 minutes.
 * 3. Back up state.db.
 * 4. Install the new binary beside the old one, which is kept as
 *    `<binary>.<old version>` so it can be put back by hand.
 * 5. Start the service again.
 */
import { chownSync, copyFileSync, existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../cli";
import pkg from "../../package.json" with { type: "json" };
import { forgeCommand, lookupAccount, UNIT_NAME, type Account } from "./service";

/** Where releases come from: package.json's `repository`, as `github:<owner>/<repo>`. */
export const RELEASE_REPO = String((pkg as { repository?: string }).repository ?? "").replace(/^github:/, "");

export interface Release {
  binary: Uint8Array;
  sums: string;
}

export interface UpdateDeps {
  isRoot: () => boolean;
  lookup: (user: string) => Account | null;
  systemctl: (args: string[]) => { code: number; out: string };
  /** The installed forge binary to replace, or null when Forge runs from a checkout. */
  binary: string | null;
  /** The release asset for this machine, e.g. forge-linux-x64. */
  asset: string;
  download: (tag: string, asset: string, token: string | undefined) => Promise<Release>;
  /** Runs `<file> version`. */
  versionOf: (file: string) => string | null;
}

const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;

/** Download a release's asset and SHA256SUMS from GitHub. Draft releases aren't found by tag: publish the draft first. */
export async function downloadRelease(tag: string, asset: string, token: string | undefined): Promise<Release> {
  const headers: Record<string, string> = { "User-Agent": "forge", "X-GitHub-Api-Version": "2022-11-28", ...(token !== undefined && { Authorization: `Bearer ${token}` }) };
  const r = await fetch(`https://api.github.com/repos/${RELEASE_REPO}/releases/tags/${encodeURIComponent(tag)}`, { headers: { ...headers, Accept: "application/vnd.github+json" } });
  if (r.status !== 200) throw new Error(`no published release ${tag} on ${RELEASE_REPO} (HTTP ${r.status}); a draft must be published first`);
  const assets = ((await r.json()) as { assets?: { name: string; url: string }[] }).assets ?? [];
  const get = async (name: string) => {
    const a = assets.find((x) => x.name === name);
    if (a === undefined) throw new Error(`release ${tag} has no ${name}`);
    const res = await fetch(a.url, { headers: { ...headers, Accept: "application/octet-stream" } });
    if (!res.ok) throw new Error(`downloading ${name} failed: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  };
  return { binary: await get(asset), sums: new TextDecoder().decode(await get("SHA256SUMS")) };
}

/**
 * Fetches `<file>` (a template tar) from the release for `version`: downloads
 * `<file>.gz`, checks it against the release's SHA256SUMS, and unpacks it to
 * `dest`. For `forge up`, so an installed Forge gets the templates its own
 * release was built with.
 */
export function releaseTemplateFetcher(version: string): (file: string, dest: string) => Promise<void> {
  return async (file, dest) => {
    const tag = `v${version}`;
    const headers = { "User-Agent": "forge", "X-GitHub-Api-Version": "2022-11-28" };
    const r = await fetch(`https://api.github.com/repos/${RELEASE_REPO}/releases/tags/${tag}`, { headers: { ...headers, Accept: "application/vnd.github+json" } });
    if (r.status !== 200) throw new Error(`no published release ${tag} on ${RELEASE_REPO} (HTTP ${r.status}) to get ${file} from`);
    const assets = ((await r.json()) as { assets?: { name: string; url: string }[] }).assets ?? [];
    const get = async (name: string): Promise<Response> => {
      const a = assets.find((x) => x.name === name);
      if (a === undefined) throw new Error(`release ${tag} has no ${name}`);
      const res = await fetch(a.url, { headers: { ...headers, Accept: "application/octet-stream" } });
      if (!res.ok) throw new Error(`downloading ${name} failed: HTTP ${res.status}`);
      return res;
    };
    const sums = await (await get("SHA256SUMS")).text();
    const want = sums.split("\n").map((l) => l.trim().split(/\s+/)).find(([, n]) => n === `${file}.gz`)?.[0];
    if (want === undefined) throw new Error(`SHA256SUMS in ${tag} doesn't list ${file}.gz`);
    const gz = `${dest}.gz.part`;
    try {
      await Bun.write(gz, await get(`${file}.gz`));
      const h = new Bun.CryptoHasher("sha256");
      for await (const chunk of Bun.file(gz).stream()) h.update(chunk);
      const got = h.digest("hex");
      if (got !== want) throw new Error(`${file}.gz's checksum is ${got}, SHA256SUMS says ${want}`);
      const p = Bun.spawnSync(["sh", "-c", 'gzip -dc "$1" > "$2.part" && mv "$2.part" "$2"', "sh", gz, dest], { stderr: "pipe" });
      if (p.exitCode !== 0) throw new Error(`unpacking ${file}.gz failed: ${p.stderr.toString().trim()}`);
    } finally {
      rmSync(gz, { force: true });
    }
  };
}

export const realUpdateDeps = (): UpdateDeps => ({
  isRoot: () => process.getuid?.() === 0,
  lookup: lookupAccount,
  systemctl: (args) => {
    const p = Bun.spawnSync(["systemctl", ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode ?? 1, out: `${p.stdout.toString()}${p.stderr.toString()}`.trim() };
  },
  binary: forgeCommand().length > 1 ? null : process.execPath,
  asset: `forge-${process.platform}-${arch}`,
  download: downloadRelease,
  versionOf: (file) => {
    const p = Bun.spawnSync([file, "version"], { stdout: "pipe", stderr: "ignore" });
    return p.exitCode === 0 ? p.stdout.toString().trim() : null;
  },
});

const USAGE = "Usage: sudo forge update <tag> [--user forge]   e.g. forge update v0.1.0";

export async function update(args: string[], io: Io, deps: UpdateDeps = realUpdateDeps()): Promise<number> {
  let tag: string | undefined;
  let user = "forge";
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { user: { type: "string" } } });
    if (positionals.length !== 1) throw new Error("give one release tag");
    tag = positionals[0];
    user = values.user ?? "forge";
  } catch (e) {
    io.err(`forge update: ${(e as Error).message}\n${USAGE}`);
    return 1;
  }
  if (tag === undefined || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    io.err(`forge update: "${tag}" isn't a release tag like v0.1.0\n${USAGE}`);
    return 1;
  }
  const binary = deps.binary;
  if (binary === null) {
    io.err("forge update: this Forge runs from a checkout, not an installed binary; there's nothing to replace");
    return 1;
  }
  if (!deps.isRoot()) {
    io.err("forge update: replacing the binary and restarting the service needs root; run it with sudo");
    return 1;
  }
  const account = deps.lookup(user);
  if (account === null) {
    io.err(`forge update: no user "${user}"`);
    return 1;
  }
  const home = join(account.home, ".forge");
  const tokenFile = join(home, "secrets", "github-token");
  const token = existsSync(tokenFile) ? (await Bun.file(tokenFile).text()).trim() : undefined;

  // 1. Download and check, before touching anything.
  io.out(`downloading ${deps.asset} from ${RELEASE_REPO} ${tag}`);
  let release: Release;
  try {
    release = await deps.download(tag, deps.asset, token);
  } catch (e) {
    io.err(`forge update: ${(e as Error).message}`);
    return 1;
  }
  const want = release.sums
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find(([, name]) => name === deps.asset)?.[0];
  const got = createHash("sha256").update(release.binary).digest("hex");
  if (want === undefined || want !== got) {
    io.err(`forge update: ${deps.asset}'s checksum ${want === undefined ? "isn't in SHA256SUMS" : `is ${got}, SHA256SUMS says ${want}`}; nothing was changed`);
    return 1;
  }
  const staged = `${binary}.new`;
  writeFileSync(staged, release.binary, { mode: 0o755 });
  const newVersion = deps.versionOf(staged);
  if (newVersion !== tag.slice(1)) {
    io.err(`forge update: the downloaded binary says it's ${newVersion ?? "unrunnable"}, not ${tag.slice(1)}; nothing was changed (it's at ${staged})`);
    return 1;
  }
  const oldVersion = deps.versionOf(binary) ?? "old";
  io.out(`checksum matches; ${deps.asset} is forge ${newVersion}`);

  // 2. Drain: stopping the service waits up to 30 minutes for running tickets.
  const installed = deps.systemctl(["is-enabled", UNIT_NAME]).code === 0;
  if (installed) {
    io.out(`stopping ${UNIT_NAME} (running tickets get up to 30 minutes to finish)`);
    const stop = deps.systemctl(["stop", UNIT_NAME]);
    if (stop.code !== 0) {
      io.err(`forge update: systemctl stop failed: ${stop.out}; nothing else was changed`);
      return 1;
    }
  }

  // 3. Back up state.db, owned by Forge's user like the original.
  const state = join(home, "state.db");
  if (existsSync(state)) {
    const backup = `${state}.before-${tag}`;
    const db = new Database(state);
    try {
      db.run("VACUUM INTO ?", [backup]);
    } finally {
      db.close();
    }
    const st = statSync(state);
    chownSync(backup, st.uid, st.gid);
    io.out(`backed up state.db to ${backup}`);
  }

  // 4. The new binary beside the old one; the old one is kept under its version.
  const kept = `${binary}.${oldVersion}`;
  copyFileSync(binary, kept);
  renameSync(staged, binary);
  io.out(`installed forge ${newVersion} at ${binary}; forge ${oldVersion} is kept at ${kept}`);

  // 5. Start again.
  if (installed) {
    const start = deps.systemctl(["start", UNIT_NAME]);
    if (start.code !== 0) {
      io.err(`forge update: systemctl start failed: ${start.out}`);
      io.err(`to put the old one back: sudo mv ${kept} ${binary} && sudo systemctl start ${UNIT_NAME}`);
      return 1;
    }
    io.out(`started ${UNIT_NAME}`);
  }
  io.out(`to put the old one back: sudo mv ${kept} ${binary} && sudo systemctl restart ${UNIT_NAME}`);
  return 0;
}
