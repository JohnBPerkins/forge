/**
 * Forge's health check (Phase 4 task 11): what `forge update` waits for after
 * installing a release before calling it good, and rolls back without.
 *
 * Run once when `forge up` starts, and served at `GET /healthz` on the admin
 * listener to callers on this machine:
 * - app: the admin API answers (it does, if you can read this);
 * - sandbox: a check sandbox starts and runs `true`;
 * - github: api.github.com answers;
 * - model: the model API answers (any HTTP status means it's reachable).
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../runner/runner";
import { VERSION } from "./version";

export type HealthName = "app" | "sandbox" | "github" | "model";

export interface HealthCheck {
  name: HealthName;
  ok: boolean;
  detail: string;
}

export interface Health {
  version: string;
  /** False until every check has run. */
  ready: boolean;
  /** True once ready with every check passing. */
  ok: boolean;
  checks: HealthCheck[];
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface HealthDeps {
  runner: Runner;
  /** A folder outside the control folder for the test sandbox's mount. */
  runsDir: string;
  fetchFn?: Fetch;
  /** The sandbox's name; the runner refuses names without Forge's prefix. */
  sandboxName?: string;
}

const TIMEOUT_MS = 20_000;
const SANDBOX_TIMEOUT_MS = 5 * 60_000;

export class HealthMonitor {
  private checks: HealthCheck[] = [{ name: "app", ok: true, detail: "the admin API answers" }];
  private done = false;

  status(): Health {
    return { version: VERSION, ready: this.done, ok: this.done && this.checks.every((c) => c.ok), checks: [...this.checks] };
  }

  /** Run the checks once; each failure is recorded with why, never thrown. */
  async run(deps: HealthDeps): Promise<Health> {
    const fetchFn = deps.fetchFn ?? ((u, init) => fetch(u, init));
    const reach = async (name: HealthName, url: string, ok: (status: number) => boolean): Promise<HealthCheck> => {
      try {
        const r = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "user-agent": "forge-health" } });
        return ok(r.status) ? { name, ok: true, detail: `${new URL(url).host} answered ${r.status}` } : { name, ok: false, detail: `${new URL(url).host} answered ${r.status}` };
      } catch (e) {
        return { name, ok: false, detail: `${new URL(url).host} can't be reached: ${(e as Error).message}` };
      }
    };
    const results = await Promise.all([
      sandboxCheck(deps),
      reach("github", "https://api.github.com/zen", (s) => s >= 200 && s < 300),
      // No key is sent: a 401 still shows the API answers.
      reach("model", "https://api.anthropic.com/v1/models", (s) => s < 500),
    ]);
    this.checks = [this.checks[0]!, ...results];
    this.done = true;
    return this.status();
  }
}

async function sandboxCheck(deps: HealthDeps): Promise<HealthCheck> {
  const name = deps.sandboxName ?? "forge-health";
  const mount = join(deps.runsDir, "health");
  rmSync(mount, { recursive: true, force: true });
  mkdirSync(mount, { recursive: true });
  try {
    const box = await deps.runner.start({ name, mount, egress: [], cpus: 1, memoryGb: 2, env: {}, kind: "plain" });
    const h = box.exec(["true"]);
    const code = await Promise.race([h.exited, Bun.sleep(SANDBOX_TIMEOUT_MS).then(() => -1)]);
    return code === 0 ? { name: "sandbox", ok: true, detail: "a check sandbox started and ran a command" } : { name: "sandbox", ok: false, detail: `a check sandbox started, but its command ${code === -1 ? "timed out" : `exited ${code}`}` };
  } catch (e) {
    return { name: "sandbox", ok: false, detail: `a check sandbox didn't start: ${(e as Error).message}` };
  } finally {
    await deps.runner.stop(name).catch(() => {});
    rmSync(mount, { recursive: true, force: true });
  }
}
