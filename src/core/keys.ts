/**
 * Keys in Settings (Phase 4 task 1): the files in `secrets/`, shown by name,
 * use and last four characters, and replaced in place. Never read back: the
 * API has no way to return a key, only to say whether one is set.
 *
 * They stay files readable only by Forge's user (mode 600). A Mac's Keychain
 * comes with local mode on the Mac, which isn't built yet.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";
import { loadManifest, type Manifest } from "./manifest";
import { paths } from "./paths";

export interface KeyInfo {
  /** The file in secrets/. */
  name: string;
  label: string;
  /** What Forge uses it for. */
  use: string;
  set: boolean;
  /** Its last four characters, or null when it isn't set. */
  tail: string | null;
}

export class KeyError extends Error {
  override name = "KeyError";
}

const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The keys this machine uses, from config.yaml and the projects' MCP servers. */
export function knownKeys(home: string, config: Pick<Config, "token_source" | "control">): Omit<KeyInfo, "set" | "tail">[] {
  const keys: Omit<KeyInfo, "set" | "tail">[] =
    config.token_source === "github-app"
      ? [{ name: "github-app.pem", label: "GitHub App", use: "Signs Forge in as its GitHub App; each run gets a one-hour token for its own repos" }]
      : [{ name: "github-token", label: "GitHub token", use: "Clones, pushes agent branches and opens pull requests" }];
  keys.push({ name: "ci-token", label: "CI token", use: "Pushes a change to .github/workflows/, only for tickets you allowed to make one" });
  if (config.control !== "local") keys.push({ name: "control-token", label: "Control repo token", use: `Reads the rules from ${config.control.slice("github:".length)}` });
  const onApi = manifests(home).filter(([, m]) => m.model_key === "api").map(([p]) => p);
  if (onApi.length > 0) {
    keys.push({ name: "anthropic-api-key", label: "Anthropic API key", use: `The model for ${onApi.join(", ")}; sbx adds it to the agent's requests, so the agent never sees it` });
  }
  for (const [project, manifest] of manifests(home)) {
    for (const [server, s] of Object.entries(manifest.mcp)) {
      if (s.secret !== null && !keys.some((k) => k.name === s.secret)) keys.push({ name: s.secret, label: `${server} (MCP)`, use: `The ${server} MCP server's token, for ${project}` });
    }
  }
  return keys;
}

/** Every project's manifest that loads. */
function manifests(home: string): [string, Manifest][] {
  const dir = paths(home).projects;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .flatMap((f): [string, Manifest][] => {
      const project = f.slice(0, -".yaml".length);
      try {
        return [[project, loadManifest(home, project)]];
      } catch {
        return [];
      }
    });
}

/** The last four characters of a key; for a PEM file, of its body, so not "----". */
function tailOf(text: string): string {
  const body = text.includes("-----BEGIN") ? text.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "") : text.trim();
  return body.slice(-4);
}

export function listKeys(home: string, config: Pick<Config, "token_source" | "control">): KeyInfo[] {
  return knownKeys(home, config).map((k) => {
    const file = join(paths(home).secrets, k.name);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st === undefined || !st.isFile()) return { ...k, set: false, tail: null };
    return { ...k, set: true, tail: tailOf(readFileSync(file, "utf8")) };
  });
}

/** Replace a key this machine uses: written whole to a new file, mode 600, then moved over the old one. */
export function replaceKey(home: string, config: Pick<Config, "token_source" | "control">, name: string, value: string): KeyInfo {
  const known = knownKeys(home, config).find((k) => k.name === name);
  if (known === undefined || !FILE.test(name)) throw new KeyError(`"${name}" isn't a key this machine uses`);
  const text = value.trim();
  if (text === "") throw new KeyError("paste the new key");
  if (name.endsWith(".pem")) {
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) || !/-----END [A-Z ]*PRIVATE KEY-----/.test(text)) throw new KeyError("that isn't a private key: paste the whole .pem file, BEGIN and END lines included");
  } else if (/\s/.test(text)) {
    throw new KeyError("a token is one line with no spaces");
  }
  const file = join(paths(home).secrets, name);
  const next = `${file}.new`;
  writeFileSync(next, `${text}\n`, { mode: 0o600 });
  renameSync(next, file);
  return { ...known, set: true, tail: tailOf(text) };
}
