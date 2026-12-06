/**
 * Which hosts each kind of sandbox may reach. The machine's sbx policy denies
 * everything; each sandbox is allowed only these.
 *
 * - An agent sandbox gets the manifest's `egress` plus the hosts its agent
 *   tool needs (the model API), which Forge adds itself so manifests list only
 *   the project's own hosts.
 * - A check sandbox runs the agent's code with no agent in it, so it gets only
 *   the manifest's hosts, and never the model API even when a manifest lists it.
 * - A ticket the owner granted hosts with its plan (Phase 4 task 16) gets them
 *   in both its sandboxes, and no other ticket does. The check sandbox still
 *   never gets the model API.
 */
import type { Manifest } from "./manifest";

/** Hosts only agent sandboxes may reach. */
export const MODEL_HOSTS = ["api.anthropic.com"] as const;

/** True when the egress entry `entry` (a host or `*.domain`) would let a sandbox reach `host`. */
export function covers(entry: string, host: string): boolean {
  return entry === host || (entry.startsWith("*.") && host.endsWith(entry.slice(1)));
}

export function agentEgress(manifest: Manifest, toolHosts: readonly string[], granted: readonly string[] = []): string[] {
  return [...new Set([...manifest.egress, ...toolHosts, ...granted])];
}

export function checkEgress(manifest: Manifest, granted: readonly string[] = []): string[] {
  return [...new Set([...manifest.egress, ...granted])].filter((entry) => !MODEL_HOSTS.some((h) => covers(entry, h)));
}
