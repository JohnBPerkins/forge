/**
 * Forge's version. A release build stamps in its tag's version
 * (`bun run release --tag v0.1.3`, through `bun build --define`), so a release
 * needs only a tag push, no version bump. Anything else, a checkout or a local
 * build, reports package.json's placeholder.
 */
import pkg from "../../package.json" with { type: "json" };

declare const FORGE_VERSION: string | undefined;

export const VERSION: string = typeof FORGE_VERSION === "string" ? FORGE_VERSION : pkg.version;
