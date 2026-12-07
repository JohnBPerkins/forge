/** Git on the host for the code viewer's mirrors (src/core/code.ts), which takes it as a dependency. */
import type { CodeGit } from "../core/code";
import { tokenForUrl } from "./credentials";
import { gitBounded, tokenEnv } from "./git";

export const hostCodeGit: CodeGit = {
  run: (cwd, args, opts = {}) => gitBounded(cwd, args, opts),
  // The same credential as review.ts's fetchPr: a token only for a github.com https URL, through the environment.
  remote: async (cwd, url, args, credentials) => gitBounded(cwd, args, { env: tokenEnv(url, await tokenForUrl(credentials, url)), timeoutMs: 10 * 60_000 }),
};
