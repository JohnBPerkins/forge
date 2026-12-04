/** Files `forge init` writes. They are only starting points; nothing overwrites an existing file. */

export const CONFIG_YAML = `# Forge per-machine settings.
control: local        # manifests live in ./control (a local git repo); or github:<owner>/forge-control to pull them from GitHub
token_source: file    # GitHub token in ./secrets/github-token (mode 600); or github-app, see docs/validator.md
# github_app_id: 123456      # with token_source: github-app; its key goes in ./secrets/github-app.pem (mode 600)
sandboxes: 3          # sandboxes this machine may run at once
# runs_dir: ~/.forge-runs   # run working copies; must be outside this folder
admin_port: 7420      # the app and admin API, on 127.0.0.1 only; publish it with tailscale serve
owners: []            # Tailscale logins allowed to use the app, e.g. [you@example.com]
# spend_per_month_usd: 200   # pause all work once this month's API-equivalent spend reaches it
`;

export const EXAMPLE_MANIFEST = `# Example project. Copy this file to projects/<name>.yaml and edit it.
project: example
repos:
  - name: you/example-site
    url: https://github.com/you/example-site.git
    check: bun test
agents:
  implementer: claude-code/sonnet
limits:
  spend_per_run_usd: 4
  minutes_per_run: 30
  # spend_per_day_usd: 20      # pause this project once today's spend reaches it
  # spend_per_month_usd: 100
concurrency:
  max_agents: 1
permissions:
  push: "agent/*"
egress: [github.com, registry.npmjs.org]   # the project's own hosts; Forge adds the model API for agents
# never_touch: [secrets/, "**/*.pem"]   # commits touching these fail the checks
# always_needs_you: [auth/]             # PRs touching these always wait for your review
# github_check: warn                    # run even if the repo check fails (default: enforce)
`;

export const IMPLEMENT_PROMPT = `# Implement a ticket

You are working one ticket inside a sandbox. Every repository of the project is
checked out under the current folder, each on a branch Forge created for you.

Rules:

- Work only inside this folder.
- Commit your work on the branch you are on, in small commits with clear messages.
  Do not push, and do not create or switch branches: Forge pushes for you.
- Do not change anything under \`.github/workflows/\`. A run that does fails its checks.
- Never add credentials, keys or tokens to any file.
- Do not delete or skip tests to make a change pass.

Forge checks your commits itself once you finish: it scans them for secrets, runs
each repository's check command and the ticket's acceptance command. Run those
checks yourself before you stop.

When you are done, write \`.forge/result.json\` in this folder (it is not committed):

\`\`\`json
{
  "version": 1,
  "outcome": "success",
  "summary": "What you changed and why, in a few sentences, for the pull request.",
  "proposed_tickets": [],
  "notes": "Anything the reviewer should know, such as what you could not finish."
}
\`\`\`

\`outcome\` is \`success\`, \`failed\` (you could not do it) or \`needs_input\` (you need a
decision from a person; say what in \`notes\`).

The ticket follows.
`;
