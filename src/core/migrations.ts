/**
 * Numbered schema migrations for state.db. Append only: never edit or reorder
 * a migration once it has shipped; add a new one instead.
 */

export interface Migration {
  id: number;
  name: string;
  sql: string;
  /**
   * Rebuilds a table other tables reference, so it runs with foreign keys
   * off, as SQLite's docs prescribe, and checks them before committing.
   */
  rebuilds?: boolean;
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "tickets, runs, events, spend, limits",
    sql: `
      CREATE TABLE tickets (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        project    TEXT NOT NULL,
        title      TEXT NOT NULL,
        body       TEXT NOT NULL DEFAULT '',
        accept     TEXT,
        state      TEXT NOT NULL CHECK (state IN ('queued', 'running', 'needs_you', 'done', 'failed')),
        reason     TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX tickets_state ON tickets (state, id);

      CREATE TABLE runs (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id  INTEGER NOT NULL REFERENCES tickets (id),
        stage      TEXT NOT NULL,
        state      TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'stopped')),
        reason     TEXT,
        started_at TEXT NOT NULL,
        ended_at   TEXT
      );
      CREATE INDEX runs_ticket ON runs (ticket_id);
      CREATE INDEX runs_state ON runs (state);

      -- The audit log: one row per action, never updated or deleted.
      CREATE TABLE events (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        at        TEXT NOT NULL,
        ticket_id INTEGER REFERENCES tickets (id),
        run_id    INTEGER REFERENCES runs (id),
        kind      TEXT NOT NULL,
        data      TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX events_ticket ON events (ticket_id, id);

      -- One row per model call, as reported in the agent's streamed output.
      CREATE TABLE spend (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        at                 TEXT NOT NULL,
        project            TEXT NOT NULL,
        ticket_id          INTEGER NOT NULL REFERENCES tickets (id),
        run_id             INTEGER NOT NULL REFERENCES runs (id),
        stage              TEXT NOT NULL,
        model              TEXT NOT NULL,
        input_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
        cost_usd           REAL,
        api_cost_usd       REAL
      );
      CREATE INDEX spend_project_at ON spend (project, at);
      CREATE INDEX spend_run ON spend (run_id);

      -- Rate-limit readings. On a subscription they cover the whole account.
      CREATE TABLE limits (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        at                    TEXT NOT NULL,
        run_id                INTEGER REFERENCES runs (id),
        status                TEXT,
        five_hour_utilization REAL,
        five_hour_resets_at   TEXT,
        seven_day_utilization REAL,
        seven_day_resets_at   TEXT,
        raw                   TEXT NOT NULL
      );
      CREATE INDEX limits_at ON limits (at);
    `,
  },
  {
    id: 2,
    name: "spend message ids, reported run cost",
    sql: `
      -- Claude Code reports a call once per content block; the id ties them to one row.
      ALTER TABLE spend ADD COLUMN message_id TEXT;
      -- What the agent tool itself says the run cost, from its final report.
      ALTER TABLE runs ADD COLUMN reported_cost_usd REAL;
    `,
  },
  {
    id: 3,
    name: "closed tickets, notes, queue order, pull requests, run logs",
    rebuilds: true,
    sql: `
      -- A new state, 'closed' (rejected or removed by the owner), means rebuilding the table for its CHECK.
      CREATE TABLE tickets_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        project    TEXT NOT NULL,
        title      TEXT NOT NULL,
        body       TEXT NOT NULL DEFAULT '',
        accept     TEXT,
        state      TEXT NOT NULL CHECK (state IN ('queued', 'running', 'needs_you', 'done', 'failed', 'closed')),
        reason     TEXT,
        -- The owner's note for the next agent, from Send back.
        note       TEXT,
        -- Run next raises it; the queue runs highest first, then oldest.
        priority   INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO tickets_new (id, project, title, body, accept, state, reason, created_at, updated_at)
        SELECT id, project, title, body, accept, state, reason, created_at, updated_at FROM tickets;
      DROP TABLE tickets;
      ALTER TABLE tickets_new RENAME TO tickets;
      CREATE INDEX tickets_state ON tickets (state, id);

      -- Pull requests Forge opened, and whether they are still open on GitHub.
      CREATE TABLE prs (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id  INTEGER NOT NULL REFERENCES tickets (id),
        run_id     INTEGER NOT NULL REFERENCES runs (id),
        repo       TEXT NOT NULL,
        number     INTEGER NOT NULL,
        url        TEXT NOT NULL,
        state      TEXT NOT NULL CHECK (state IN ('open', 'merged', 'closed')),
        checked_at TEXT,
        UNIQUE (repo, number)
      );
      CREATE INDEX prs_state ON prs (state);

      -- What the agent printed, for the app's live log. Capped per run.
      CREATE TABLE run_log (
        id     INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES runs (id),
        at     TEXT NOT NULL,
        kind   TEXT NOT NULL,
        line   TEXT NOT NULL
      );
      CREATE INDEX run_log_run ON run_log (run_id, id);
    `,
  },
  {
    id: 4,
    name: "pauses",
    sql: `
      -- Paused work: 'machine' or 'project:<name>', by the owner or by Forge at a spend cap.
      CREATE TABLE pauses (
        scope  TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        by     TEXT NOT NULL,
        at     TEXT NOT NULL
      );
    `,
  },
  {
    id: 5,
    name: "ideas and specs",
    sql: `
      -- What a row is: a ticket to implement, an idea for intake, or an epic.
      -- An idea has project '' until intake picks one.
      ALTER TABLE tickets ADD COLUMN type TEXT NOT NULL DEFAULT 'ticket' CHECK (type IN ('ticket', 'idea', 'epic'));
      -- Intake's spec for an idea, as JSON (src/core/result.ts, Spec).
      ALTER TABLE tickets ADD COLUMN spec TEXT;
    `,
  },
  {
    id: 6,
    name: "epics",
    sql: `
      -- A child ticket's epic.
      ALTER TABLE tickets ADD COLUMN parent_id INTEGER REFERENCES tickets (id);
      -- Ticket ids that must be done first, as a JSON list.
      ALTER TABLE tickets ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';
      -- The paths a child ticket declares it will change, as a JSON list.
      ALTER TABLE tickets ADD COLUMN paths TEXT NOT NULL DEFAULT '[]';
      -- An epic's plan from the planner, as JSON (src/core/result.ts, PlannedTicket[]).
      ALTER TABLE tickets ADD COLUMN plan TEXT;
      CREATE INDEX tickets_parent ON tickets (parent_id);
    `,
  },
  {
    id: 7,
    name: "the backlog",
    rebuilds: true,
    sql: `
      -- A new state, 'parked' (in the backlog: accepted, not scheduled), means rebuilding the table for its CHECK.
      CREATE TABLE tickets_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        project    TEXT NOT NULL,
        title      TEXT NOT NULL,
        body       TEXT NOT NULL DEFAULT '',
        accept     TEXT,
        state      TEXT NOT NULL CHECK (state IN ('queued', 'running', 'needs_you', 'done', 'failed', 'closed', 'parked')),
        reason     TEXT,
        note       TEXT,
        priority   INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        type       TEXT NOT NULL DEFAULT 'ticket' CHECK (type IN ('ticket', 'idea', 'epic')),
        spec       TEXT,
        parent_id  INTEGER REFERENCES tickets (id),
        depends_on TEXT NOT NULL DEFAULT '[]',
        paths      TEXT NOT NULL DEFAULT '[]',
        plan       TEXT,
        -- A backlog item's details: why it matters, a rough size, tags, links, and when to look at it again.
        why        TEXT,
        size       TEXT CHECK (size IN ('S', 'M', 'L')),
        tags       TEXT NOT NULL DEFAULT '[]',
        links      TEXT NOT NULL DEFAULT '[]',
        revisit_on TEXT
      );
      INSERT INTO tickets_new (id, project, title, body, accept, state, reason, note, priority, created_at, updated_at, type, spec, parent_id, depends_on, paths, plan)
        SELECT id, project, title, body, accept, state, reason, note, priority, created_at, updated_at, type, spec, parent_id, depends_on, paths, plan FROM tickets;
      DROP TABLE tickets;
      ALTER TABLE tickets_new RENAME TO tickets;
      CREATE INDEX tickets_state ON tickets (state, id);
      CREATE INDEX tickets_parent ON tickets (parent_id);
    `,
  },
  {
    id: 8,
    name: "ticket depth",
    sql: `
      -- 0 for work the owner added, 1 for a planned child, one more for each proposal down from it.
      ALTER TABLE tickets ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 9,
    name: "work the owner unblocked",
    sql: `
      -- When the owner last put it back in the queue (Send back, Approve, Promote); it goes first. Cleared when claimed.
      ALTER TABLE tickets ADD COLUMN unblocked_at TEXT;
    `,
  },
  {
    id: 10,
    name: "the model each run used",
    sql: `
      ALTER TABLE runs ADD COLUMN model TEXT;
    `,
  },
  {
    id: 11,
    name: "jobs",
    rebuilds: true,
    sql: `
      -- A new ticket type, 'job' (a read-only job's run), means rebuilding the table for its CHECK.
      CREATE TABLE tickets_new (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        project      TEXT NOT NULL,
        title        TEXT NOT NULL,
        body         TEXT NOT NULL DEFAULT '',
        accept       TEXT,
        state        TEXT NOT NULL CHECK (state IN ('queued', 'running', 'needs_you', 'done', 'failed', 'closed', 'parked')),
        reason       TEXT,
        note         TEXT,
        priority     INTEGER NOT NULL DEFAULT 0,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        type         TEXT NOT NULL DEFAULT 'ticket' CHECK (type IN ('ticket', 'idea', 'epic', 'job')),
        spec         TEXT,
        parent_id    INTEGER REFERENCES tickets (id),
        depends_on   TEXT NOT NULL DEFAULT '[]',
        paths        TEXT NOT NULL DEFAULT '[]',
        plan         TEXT,
        why          TEXT,
        size         TEXT CHECK (size IN ('S', 'M', 'L')),
        tags         TEXT NOT NULL DEFAULT '[]',
        links        TEXT NOT NULL DEFAULT '[]',
        revisit_on   TEXT,
        depth        INTEGER NOT NULL DEFAULT 0,
        unblocked_at TEXT,
        -- The job (jobs/<name>.yaml) a ticket was made for, if any.
        job          TEXT
      );
      INSERT INTO tickets_new (id, project, title, body, accept, state, reason, note, priority, created_at, updated_at, type, spec, parent_id, depends_on, paths, plan, why, size, tags, links, revisit_on, depth, unblocked_at)
        SELECT id, project, title, body, accept, state, reason, note, priority, created_at, updated_at, type, spec, parent_id, depends_on, paths, plan, why, size, tags, links, revisit_on, depth, unblocked_at FROM tickets;
      DROP TABLE tickets;
      ALTER TABLE tickets_new RENAME TO tickets;
      CREATE INDEX tickets_state ON tickets (state, id);
      CREATE INDEX tickets_parent ON tickets (parent_id);
      CREATE INDEX tickets_job ON tickets (job);

      -- Each job's place in its schedule: the last minute Forge looked, and when it last fired.
      CREATE TABLE jobs (
        name         TEXT PRIMARY KEY,
        last_checked TEXT NOT NULL,
        last_fired   TEXT
      );
    `,
  },
  {
    id: 12,
    name: "problems",
    sql: `
      -- Things that go wrong, grouped by signature so repeats count up instead of piling up.
      CREATE TABLE problems (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        signature  TEXT NOT NULL UNIQUE,
        kind       TEXT NOT NULL,
        project    TEXT NOT NULL,
        title      TEXT NOT NULL,
        status     TEXT NOT NULL CHECK (status IN ('open', 'watching', 'resolved', 'wont_fix')),
        first_seen TEXT NOT NULL,
        last_seen  TEXT NOT NULL,
        count      INTEGER NOT NULL DEFAULT 1,
        -- Why it was closed as won't fix, or who resolved it.
        note       TEXT
      );
      CREATE INDEX problems_status ON problems (status, last_seen);
      CREATE TABLE problem_occurrences (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        problem_id INTEGER NOT NULL REFERENCES problems (id),
        at         TEXT NOT NULL,
        ticket_id  INTEGER REFERENCES tickets (id),
        run_id     INTEGER REFERENCES runs (id),
        detail     TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX problem_occurrences_problem ON problem_occurrences (problem_id, id);
    `,
  },
  {
    id: 13,
    name: "settings",
    sql: `
      -- Values the owner sets in the app, kept on this machine (config.yaml is owner-edited; the app never writes it).
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    `,
  },
  {
    id: 14,
    name: "owner steps",
    sql: `
      -- A step the agent asked the owner to do outside Forge (Phase 4 task 15), as JSON; set only while the ticket waits for it.
      ALTER TABLE tickets ADD COLUMN owner_step TEXT;
    `,
  },
  {
    id: 15,
    name: "epic splits",
    sql: `
      -- The epics a spec too big for one epic is split into (Phase 4 task 18), as JSON; null unless the planner split it.
      ALTER TABLE tickets ADD COLUMN split TEXT;
    `,
  },
  {
    id: 16,
    name: "ticket hosts",
    sql: `
      -- Hosts the owner granted this ticket beyond its manifest's egress, with plan approval (Phase 4 task 16), as JSON.
      ALTER TABLE tickets ADD COLUMN hosts TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: 17,
    name: "ci grants",
    sql: `
      -- Why the owner allowed this ticket to change .github/workflows/ (Phase 4 task 17); null for every other ticket.
      ALTER TABLE tickets ADD COLUMN ci TEXT;
    `,
  },
  {
    id: 18,
    name: "defer",
    sql: `
      -- A decision the owner put off (Phase 4 task 4): until when, why, and how often; at most twice.
      ALTER TABLE tickets ADD COLUMN deferred_until TEXT;
      ALTER TABLE tickets ADD COLUMN defer_reason TEXT;
      ALTER TABLE tickets ADD COLUMN defer_count INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 19,
    name: "artifacts",
    sql: `
      -- Typed artifacts agents publish (Phase 4 task 7): a ticket's, by name, one row per version.
      CREATE TABLE artifacts (
        id         INTEGER PRIMARY KEY,
        ticket_id  INTEGER NOT NULL REFERENCES tickets(id),
        run_id     INTEGER REFERENCES runs(id),
        project    TEXT NOT NULL,
        name       TEXT NOT NULL,
        version    INTEGER NOT NULL,
        type       TEXT NOT NULL,
        title      TEXT NOT NULL,
        content    TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (ticket_id, name, version)
      );
      CREATE TABLE quiz_results (
        id          INTEGER PRIMARY KEY,
        artifact_id INTEGER NOT NULL REFERENCES artifacts(id),
        by          TEXT NOT NULL,
        answers     TEXT NOT NULL,
        score       INTEGER NOT NULL,
        total       INTEGER NOT NULL,
        created_at  TEXT NOT NULL
      );
    `,
  },
  {
    id: 20,
    name: "schedules",
    sql: `
      -- Phase 4 task 8: a job the owner paused, and jobs agents suggest, which wait for approval.
      ALTER TABLE jobs ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE job_suggestions (
        id         INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        yaml       TEXT NOT NULL,
        prompt     TEXT NOT NULL,
        why        TEXT NOT NULL,
        ticket_id  INTEGER REFERENCES tickets(id),
        state      TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'approved', 'rejected')),
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
    `,
  },
  {
    id: 21,
    name: "summaries",
    sql: `
      -- The morning brief and evening summary (Phase 4 task 5), written only when something changed; seen_at once the owner has read one.
      CREATE TABLE summaries (
        id      INTEGER PRIMARY KEY,
        kind    TEXT NOT NULL CHECK (kind IN ('morning', 'evening')),
        at      TEXT NOT NULL,
        content TEXT NOT NULL,
        seen_at TEXT
      );
    `,
  },
  {
    id: 22,
    name: "review",
    sql: `
      -- The diff viewer (Phase 4 task 6): each PR's head when the owner last reviewed it, and files marked viewed (by blob, so a changed file is unmarked).
      CREATE TABLE review_marks (
        ticket_id INTEGER NOT NULL REFERENCES tickets(id),
        repo      TEXT NOT NULL,
        sha       TEXT NOT NULL,
        at        TEXT NOT NULL,
        PRIMARY KEY (ticket_id, repo)
      );
      CREATE TABLE diff_viewed (
        ticket_id INTEGER NOT NULL REFERENCES tickets(id),
        repo      TEXT NOT NULL,
        path      TEXT NOT NULL,
        blob      TEXT NOT NULL,
        at        TEXT NOT NULL,
        PRIMARY KEY (ticket_id, repo, path)
      );
    `,
  },
  {
    id: 23,
    name: "review_drafts",
    sql: `
      -- Line comments the owner has written but not sent yet: kept here so they survive a reload and show on any device; sent and cleared by Approve, Send back or Reject.
      CREATE TABLE review_drafts (
        id         INTEGER PRIMARY KEY,
        ticket_id  INTEGER NOT NULL REFERENCES tickets(id),
        repo       TEXT NOT NULL,
        path       TEXT NOT NULL,
        line       INTEGER NOT NULL,
        start_line INTEGER,
        side       TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
        body       TEXT NOT NULL,
        at         TEXT NOT NULL
      );
      CREATE INDEX review_drafts_ticket ON review_drafts (ticket_id, id);
    `,
  },
  {
    id: 24,
    name: "commit_origins",
    sql: `
      -- Which ticket and run produced each commit Forge pushed or merged, for Forge-aware blame (src/core/provenance.ts).
      CREATE TABLE commit_origins (
        repo      TEXT NOT NULL,
        sha       TEXT NOT NULL,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id),
        run_id    INTEGER REFERENCES runs(id),
        kind      TEXT NOT NULL CHECK (kind IN ('agent', 'epic_merge', 'pr_merge')),
        at        TEXT NOT NULL,
        PRIMARY KEY (repo, sha, kind)
      );
      CREATE INDEX commit_origins_ticket ON commit_origins (ticket_id);
    `,
  },
  {
    id: 25,
    name: "code_symbols",
    sql: `
      -- The code viewer's navigation index (src/core/nav.ts): tree-sitter tags per blob, so a file unchanged across commits and branches is parsed once.
      CREATE TABLE code_symbols (
        blob     TEXT NOT NULL,
        lang     TEXT NOT NULL,
        name     TEXT NOT NULL,
        kind     TEXT NOT NULL,
        role     TEXT NOT NULL CHECK (role IN ('def', 'ref')),
        line     INTEGER NOT NULL,
        col      INTEGER NOT NULL,
        end_line INTEGER,
        scope    TEXT
      );
      CREATE INDEX code_symbols_blob ON code_symbols (blob);
      CREATE INDEX code_symbols_name ON code_symbols (name, role);
      -- Blobs already parsed (a blob with no symbols has no rows above, but is still here).
      CREATE TABLE code_indexed (
        blob TEXT PRIMARY KEY,
        at   TEXT NOT NULL
      );
    `,
  },
];
