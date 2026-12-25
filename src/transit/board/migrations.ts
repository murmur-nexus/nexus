import { rebuildNeedsHumanRows, type StatementLike } from "./eventRows.js";

// Each board file's schema is a list of migrations keyed on `PRAGMA
// user_version`: migration N leaves the file at user_version N. The lists are
// append-only. A later card adds a schema change by appending
// `{ version: <length + 1>, name, sql }` to the right list and never edits a
// shipped entry. A file whose user_version is above its list's length was
// written by newer code and is refused on open.

export interface Migration {
  /** 1-based and contiguous: entry i has version i + 1. */
  version: number;
  name: string;
  /** Statements run with `exec`, inside the migration's transaction. */
  sql: string;
  /** Runs right after `sql`, inside the same transaction, for what SQL alone cannot do. */
  apply?: (db: MigrationConnection) => void;
}

/** What a migration's `apply` may use: the part both bindings (better-sqlite3, doltlite) share. */
export interface MigrationConnection {
  prepare(sql: string): StatementLike;
}

/** What the runners need of a connection, on either binding. */
interface MigrationTarget extends MigrationConnection {
  exec(sql: string): void;
  readonly inTransaction: boolean;
}

/** Content file (`content.doltlite`; `content.sqlite` before board history). */
export const CONTENT_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "content schema",
    sql: `
CREATE TABLE board (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  board_id    TEXT NOT NULL CHECK (board_id GLOB 'brd_*'),
  next_number INTEGER NOT NULL CHECK (next_number >= 1),
  created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE cards (
  card_id     TEXT PRIMARY KEY CHECK (card_id GLOB 'crd_*'),
  board_id    TEXT NOT NULL,
  number      INTEGER NOT NULL CHECK (number >= 1),
  title       TEXT NOT NULL,
  stage       TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('idle','awaiting','stalled','blocked','complete','parked')),
  position    INTEGER NOT NULL,
  epic        TEXT,
  legacy_id   TEXT,
  archived_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (board_id, number)
) STRICT;
CREATE INDEX cards_by_stage ON cards (board_id, stage, position);
CREATE INDEX cards_by_epic ON cards (board_id, epic);
CREATE UNIQUE INDEX cards_by_legacy_id ON cards (legacy_id) WHERE legacy_id IS NOT NULL;

CREATE TABLE card_fields (
  card_id TEXT NOT NULL REFERENCES cards (card_id),
  name    TEXT NOT NULL,
  type    TEXT NOT NULL CHECK (type IN ('text','url','file','number','date','select')),
  value   TEXT,
  PRIMARY KEY (card_id, name)
) STRICT;

CREATE TABLE card_deps (
  card_id    TEXT NOT NULL REFERENCES cards (card_id),
  depends_on TEXT NOT NULL REFERENCES cards (card_id),
  PRIMARY KEY (card_id, depends_on),
  CHECK (card_id <> depends_on)
) STRICT;
CREATE INDEX card_deps_by_depends_on ON card_deps (depends_on);

CREATE TABLE reports (
  report_id    TEXT PRIMARY KEY,
  card_id      TEXT NOT NULL REFERENCES cards (card_id),
  stage        TEXT NOT NULL,
  session_id   TEXT,
  formation_id TEXT,
  outcome      TEXT NOT NULL CHECK (outcome IN ('success','rejected','blocked','failed')),
  summary      TEXT,
  extra        TEXT CHECK (extra IS NULL OR json_valid(extra)),
  at           INTEGER NOT NULL,
  CHECK ((session_id IS NULL) <> (formation_id IS NULL))
) STRICT;
CREATE INDEX reports_by_stage ON reports (card_id, stage, report_id);

CREATE TABLE deliverables (
  deliverable_id TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards (card_id),
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  uri            TEXT NOT NULL,
  produced_by    TEXT NOT NULL,
  report_id      TEXT NOT NULL REFERENCES reports (report_id),
  at             INTEGER NOT NULL
) STRICT;
CREATE INDEX deliverables_by_kind ON deliverables (card_id, kind);
CREATE INDEX deliverables_by_producer ON deliverables (card_id, produced_by);

CREATE TABLE card_stage_notes (
  card_id      TEXT NOT NULL REFERENCES cards (card_id),
  stage        TEXT NOT NULL,
  origin_stage TEXT NOT NULL,
  body         TEXT NOT NULL,
  at           INTEGER NOT NULL,
  PRIMARY KEY (card_id, stage, origin_stage)
) STRICT;

CREATE TABLE transitions (
  transition_id  TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards (card_id),
  from_stage     TEXT,
  to_stage       TEXT,
  outcome        TEXT NOT NULL CHECK (outcome IN ('advanced','stalled','reversed','skipped','manual')),
  session_id     TEXT,
  formation_id   TEXT,
  result_summary TEXT CHECK (result_summary IS NULL OR length(result_summary) <= 2000),
  actor          TEXT NOT NULL,
  at             INTEGER NOT NULL,
  CHECK (session_id IS NULL OR formation_id IS NULL)
) STRICT;
CREATE INDEX transitions_by_card ON transitions (card_id, transition_id);

CREATE TABLE events (
  event_id    TEXT PRIMARY KEY CHECK (event_id GLOB 'evt_*'),
  board_id    TEXT NOT NULL,
  card_id     TEXT REFERENCES cards (card_id),
  kind        TEXT NOT NULL,
  name        TEXT,
  payload     TEXT CHECK (payload IS NULL OR json_valid(payload)),
  needs_human INTEGER NOT NULL DEFAULT 0 CHECK (needs_human IN (0, 1)),
  at          INTEGER NOT NULL,
  CHECK (kind <> 'domain' OR name IS NOT NULL)
) STRICT;
CREATE INDEX events_by_cursor ON events (board_id, event_id);
CREATE INDEX events_by_needs_human ON events (board_id, needs_human, event_id);
CREATE INDEX events_by_card ON events (card_id, event_id);
`,
  },
  {
    version: 2,
    name: "card unknown keys",
    sql: `
CREATE TABLE card_unknown_keys (
  card_id TEXT PRIMARY KEY REFERENCES cards (card_id),
  toml    TEXT NOT NULL CHECK (length(toml) > 0)
) STRICT;
`,
  },
  {
    version: 3,
    name: "tracks, exits and visits",
    // SQLite cannot alter a CHECK, so transitions is rebuilt to admit 'routed'.
    // Old rows keep their order and read null in every new column.
    sql: `
CREATE TABLE transitions_v3 (
  transition_id  TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards (card_id),
  from_stage     TEXT,
  from_track     TEXT,
  to_stage       TEXT,
  to_track       TEXT,
  outcome        TEXT NOT NULL CHECK (outcome IN ('advanced','stalled','reversed','skipped','manual','routed')),
  exit           TEXT CHECK (exit IS NULL OR exit IN ('to','return_to')),
  report_id      TEXT REFERENCES reports (report_id),
  session_id     TEXT,
  formation_id   TEXT,
  result_summary TEXT CHECK (result_summary IS NULL OR length(result_summary) <= 2000),
  actor          TEXT NOT NULL,
  at             INTEGER NOT NULL,
  CHECK (session_id IS NULL OR formation_id IS NULL)
) STRICT;
INSERT INTO transitions_v3 (transition_id, card_id, from_stage, to_stage, outcome, session_id, formation_id, result_summary, actor, at)
  SELECT transition_id, card_id, from_stage, to_stage, outcome, session_id, formation_id, result_summary, actor, at
  FROM transitions ORDER BY at, rowid;
DROP TABLE transitions;
ALTER TABLE transitions_v3 RENAME TO transitions;
CREATE INDEX transitions_by_card ON transitions (card_id, transition_id);

ALTER TABLE reports ADD COLUMN track TEXT;
ALTER TABLE reports ADD COLUMN visit INTEGER CHECK (visit IS NULL OR visit >= 1);
`,
  },
  {
    version: 4,
    name: "event reasons, append-only events, needs_human",
    // A raise written before reasons were recorded gets its payload's reason,
    // or one naming its kind. The open items are then folded from the whole log.
    sql: `
ALTER TABLE events ADD COLUMN reason TEXT;
UPDATE events SET reason = CASE
  WHEN json_type(payload, '$.reason') = 'text' AND trim(json_extract(payload, '$.reason')) <> ''
  THEN json_extract(payload, '$.reason')
  ELSE kind || ' (raised before needs_human reasons were recorded)'
END WHERE needs_human = 1;

CREATE TRIGGER events_append_only_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER events_append_only_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TABLE needs_human (
  card_id        TEXT PRIMARY KEY REFERENCES cards (card_id),
  event_id       TEXT NOT NULL REFERENCES events (event_id),
  since_event_id TEXT NOT NULL REFERENCES events (event_id),
  kind           TEXT NOT NULL,
  name           TEXT,
  reason         TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  raised_at      INTEGER NOT NULL,
  since          INTEGER NOT NULL,
  CHECK (since_event_id <= event_id)
) STRICT;
CREATE INDEX needs_human_by_since ON needs_human (since_event_id);
`,
    apply: (db) => {
      rebuildNeedsHumanRows((sql) => db.prepare(sql));
    },
  },
  {
    version: 5,
    name: "deleted cards",
    // A deleted card's row stays as a tombstone: its events, reports and
    // transitions reference it, and events are append-only.
    sql: "ALTER TABLE cards ADD COLUMN deleted_at INTEGER;",
  },
  {
    version: 6,
    name: "script runs",
    // A script run's report and transitions name it by `script_id`. SQLite
    // cannot alter a CHECK, so reports is rebuilt, and with it the two tables
    // that reference it: under foreign_keys = ON a child must point at the new
    // table before the old one is dropped. RENAME rewrites the children's
    // REFERENCES clauses. Rows keep their order, and every index is re-created.
    sql: `
CREATE TABLE reports_v6 (
  report_id    TEXT PRIMARY KEY,
  card_id      TEXT NOT NULL REFERENCES cards (card_id),
  stage        TEXT NOT NULL,
  session_id   TEXT,
  formation_id TEXT,
  script_id    TEXT CHECK (script_id IS NULL OR script_id GLOB 'scr_*'),
  outcome      TEXT NOT NULL CHECK (outcome IN ('success','rejected','blocked','failed')),
  summary      TEXT,
  extra        TEXT CHECK (extra IS NULL OR json_valid(extra)),
  at           INTEGER NOT NULL,
  track        TEXT,
  visit        INTEGER CHECK (visit IS NULL OR visit >= 1),
  CHECK ((session_id IS NOT NULL) + (formation_id IS NOT NULL) + (script_id IS NOT NULL) = 1)
) STRICT;
INSERT INTO reports_v6 (report_id, card_id, stage, session_id, formation_id, outcome, summary, extra, at, track, visit)
  SELECT report_id, card_id, stage, session_id, formation_id, outcome, summary, extra, at, track, visit
  FROM reports ORDER BY rowid;

CREATE TABLE deliverables_v6 (
  deliverable_id TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards (card_id),
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  uri            TEXT NOT NULL,
  produced_by    TEXT NOT NULL,
  report_id      TEXT NOT NULL REFERENCES reports_v6 (report_id),
  at             INTEGER NOT NULL
) STRICT;
INSERT INTO deliverables_v6 (deliverable_id, card_id, name, kind, uri, produced_by, report_id, at)
  SELECT deliverable_id, card_id, name, kind, uri, produced_by, report_id, at
  FROM deliverables ORDER BY rowid;

CREATE TABLE transitions_v6 (
  transition_id  TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards (card_id),
  from_stage     TEXT,
  from_track     TEXT,
  to_stage       TEXT,
  to_track       TEXT,
  outcome        TEXT NOT NULL CHECK (outcome IN ('advanced','stalled','reversed','skipped','manual','routed')),
  exit           TEXT CHECK (exit IS NULL OR exit IN ('to','return_to')),
  report_id      TEXT REFERENCES reports_v6 (report_id),
  session_id     TEXT,
  formation_id   TEXT,
  script_id      TEXT CHECK (script_id IS NULL OR script_id GLOB 'scr_*'),
  result_summary TEXT CHECK (result_summary IS NULL OR length(result_summary) <= 2000),
  actor          TEXT NOT NULL,
  at             INTEGER NOT NULL,
  CHECK (session_id IS NULL OR formation_id IS NULL),
  CHECK ((session_id IS NOT NULL) + (formation_id IS NOT NULL) + (script_id IS NOT NULL) <= 1)
) STRICT;
INSERT INTO transitions_v6 (transition_id, card_id, from_stage, from_track, to_stage, to_track, outcome, exit, report_id,
                            session_id, formation_id, result_summary, actor, at)
  SELECT transition_id, card_id, from_stage, from_track, to_stage, to_track, outcome, exit, report_id,
         session_id, formation_id, result_summary, actor, at
  FROM transitions ORDER BY at, rowid;

DROP TABLE deliverables;
DROP TABLE transitions;
DROP TABLE reports;
ALTER TABLE reports_v6 RENAME TO reports;
ALTER TABLE deliverables_v6 RENAME TO deliverables;
ALTER TABLE transitions_v6 RENAME TO transitions;
CREATE INDEX reports_by_stage ON reports (card_id, stage, report_id);
CREATE INDEX deliverables_by_kind ON deliverables (card_id, kind);
CREATE INDEX deliverables_by_producer ON deliverables (card_id, produced_by);
CREATE INDEX transitions_by_card ON transitions (card_id, transition_id);
`,
  },
  {
    version: 7,
    name: "superseded deliverables",
    // A routed backward move marks the deliverables of the stages it reverses
    // instead of deleting them: they stay as history, out of default reads.
    sql: `
ALTER TABLE deliverables ADD COLUMN superseded_at INTEGER;
ALTER TABLE deliverables ADD COLUMN superseded_by TEXT REFERENCES transitions (transition_id) CHECK ((superseded_by IS NULL) = (superseded_at IS NULL));
`,
  },
  {
    version: 8,
    name: "deliverable content",
    // What a deliverable's file held when it was attached: its hash and size,
    // and on a git workspace the blob and commit holding those bytes. Never the
    // content itself. Rows from before this migration keep all six NULL.
    sql: `
ALTER TABLE deliverables ADD COLUMN sha256 TEXT CHECK (sha256 IS NULL OR (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE deliverables ADD COLUMN size INTEGER CHECK (size IS NULL OR size >= 0);
ALTER TABLE deliverables ADD COLUMN content_note TEXT;
ALTER TABLE deliverables ADD COLUMN git_blob TEXT;
ALTER TABLE deliverables ADD COLUMN git_commit TEXT;
ALTER TABLE deliverables ADD COLUMN commit_note TEXT;
`,
  },
  {
    version: 9,
    name: "run profiles",
    // What each capsule run used, measured from its cgroup when it ended: the
    // board's workload record, read per (address, capsule) to expect the next run's need.
    // A row names its card but outlives it: deleting a card keeps its profiles.
    sql: `
CREATE TABLE run_profiles (
  profile_id        TEXT PRIMARY KEY CHECK (profile_id GLOB 'prf_*'),
  card_id           TEXT NOT NULL,
  stage             TEXT NOT NULL,
  address           TEXT NOT NULL,
  capsule_key       TEXT NOT NULL CHECK (length(capsule_key) > 0),
  run_id            TEXT NOT NULL,
  fence             INTEGER NOT NULL CHECK (fence >= 1),
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER NOT NULL,
  memory_peak_bytes INTEGER CHECK (memory_peak_bytes IS NULL OR memory_peak_bytes >= 0),
  cpu_usec          INTEGER CHECK (cpu_usec IS NULL OR cpu_usec >= 0),
  ramp_ms           INTEGER CHECK (ramp_ms IS NULL OR ramp_ms >= 0),
  unmeasured        TEXT CHECK (unmeasured IS NULL OR length(trim(unmeasured)) > 0),
  CHECK ((memory_peak_bytes IS NULL) = (unmeasured IS NOT NULL))
) STRICT;
CREATE INDEX run_profiles_by_address ON run_profiles (address, capsule_key, ended_at);
`,
  },
  {
    version: 10,
    name: "event actor and reason",
    // Who wrote each event (the board history's actor of the writing command or
    // driver) and why, when the command was given --reason: the board's log of how
    // it was operated. Rows from before this migration keep both NULL.
    sql: `
ALTER TABLE events ADD COLUMN actor TEXT;
ALTER TABLE events ADD COLUMN actor_reason TEXT;
`,
  },
  {
    version: 11,
    name: "chosen tracks",
    // The deliverable whose `Track:` line chose a `to_chosen` move. It names a
    // deliverable id without REFERENCES deliverables: rerun, clear, mv and card
    // delete remove deliverable rows under foreign_keys = ON, and a chosen move
    // must not block them. A reader whose id finds no row says it was removed.
    // Rows from before this migration keep it NULL.
    sql: "ALTER TABLE transitions ADD COLUMN chosen_by TEXT;",
  },
  {
    version: 12,
    name: "routed outcome",
    // The report outcome that made an advanced or routed move, so an exit's
    // max_rounds is counted from transitions, never stored. Rows from before
    // this migration read NULL and count as no round.
    sql: "ALTER TABLE transitions ADD COLUMN report_outcome TEXT CHECK (report_outcome IS NULL OR report_outcome IN ('success','rejected','blocked','failed'));",
  },
  {
    version: 13,
    name: "card touches",
    // The repository paths a card declares it will change, as a JSON array of
    // strings; NULL for none. Board state, not card-file state: an import neither
    // reads nor clears it. Rows from before this migration keep it NULL.
    sql: "ALTER TABLE cards ADD COLUMN touches TEXT;",
  },
  {
    version: 14,
    name: "run profile scope",
    // Whether a measured run was counted as its whole Murmur scope
    // (`murmur-<pid>-<n>.scope`), the supervisor's helper processes included
    //: 1 when it was, 0 when it was measured from its own cgroups
    // alone. NULL for an unmeasured run; rows from before this migration keep it NULL.
    sql: "ALTER TABLE run_profiles ADD COLUMN whole_scope INTEGER CHECK (whole_scope IS NULL OR (whole_scope IN (0, 1) AND unmeasured IS NULL));",
  },
  {
    version: 15,
    name: "run peak cores",
    // The most CPU a measured run used between two readings of its cgroups, in
    // thousandths of a core. `nexus transit capacity` suggests a CPU
    // limit from it; admission does not read it. NULL for an unmeasured run and
    // for one that ended before a second reading; rows from before this migration
    // keep it NULL.
    sql: "ALTER TABLE run_profiles ADD COLUMN peak_cores_milli INTEGER CHECK (peak_cores_milli IS NULL OR (peak_cores_milli >= 0 AND unmeasured IS NULL));",
  },
  {
    version: 16,
    name: "run profile left out",
    // The processes of a measured run that its figures do not count, because the
    // run was measured from its Murmur scopes alone: the most of them at a reading,
    // and the most memory they held at one. Both NULL for an unmeasured run and for
    // one that left none out; the bytes also when no reading gave them. Rows from
    // before this migration keep them NULL.
    sql: `
ALTER TABLE run_profiles ADD COLUMN left_out_processes INTEGER CHECK (left_out_processes IS NULL OR (left_out_processes > 0 AND unmeasured IS NULL));
ALTER TABLE run_profiles ADD COLUMN left_out_bytes INTEGER CHECK (left_out_bytes IS NULL OR (left_out_bytes >= 0 AND left_out_processes IS NOT NULL));
`,
  },
  {
    version: 17,
    name: "run resources used",
    // What each session of a run reached of its limits, as mur wrote it in the
    // session's trace: a JSON array of { member, used }, `used` by limit name.
    // `nexus transit capacity` shows it; admission does not read it. NULL when no
    // session gave figures, never an empty array, and allowed beside an unmeasured
    // reason, which is about nexus's own readings; rows from before this migration
    // keep it NULL.
    sql: "ALTER TABLE run_profiles ADD COLUMN resources_used TEXT CHECK (resources_used IS NULL OR CASE WHEN json_valid(resources_used) THEN json_type(resources_used) = 'array' AND json_array_length(resources_used) > 0 ELSE 0 END);",
  },
];

/** The content schema this nexus reads and writes: the content migration count. A board backup records it, and a restore refuses a higher one. */
export const CONTENT_SCHEMA = CONTENT_MIGRATIONS.length;

/** Lease file (`leases.sqlite`), D1 and D5. No foreign key: the cards table is in the other file. */
export const LEASE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "lease schema",
    sql: `
CREATE TABLE leases (
  card_id      TEXT NOT NULL,
  track        TEXT NOT NULL,
  daemon_id    TEXT,
  fence        INTEGER NOT NULL DEFAULT 0 CHECK (fence >= 0),
  acquired_at  INTEGER,
  expires_at   INTEGER,
  session_id   TEXT,
  formation_id TEXT,
  PRIMARY KEY (card_id, track),
  CHECK (session_id IS NULL OR formation_id IS NULL),
  CHECK (daemon_id IS NULL OR (acquired_at IS NOT NULL AND expires_at IS NOT NULL))
) STRICT;
`,
  },
  {
    version: 2,
    name: "lease capsule reservation",
    sql: "ALTER TABLE leases ADD COLUMN capsules INTEGER NOT NULL DEFAULT 0 CHECK (capsules >= 0);",
  },
  {
    version: 3,
    name: "script runs",
    // recordRun writes all three run ids at once and claim nulls all three, so at most one is ever set.
    sql: "ALTER TABLE leases ADD COLUMN script_id TEXT CHECK (script_id IS NULL OR script_id GLOB 'scr_*');",
  },
  {
    version: 4,
    name: "seized leases",
    // 1 when a person's command took the key (seize), 0 when a driver claimed it. Only the claim and seize
    // write it, so a released row still says who held it last; expiry reads it to tell the two apart.
    sql: "ALTER TABLE leases ADD COLUMN seized INTEGER NOT NULL DEFAULT 0 CHECK (seized IN (0, 1));",
  },
  {
    version: 5,
    name: "lease run demand",
    // What the run holding the lease is expected to need, written by the claim, and
    // the memory.current its sampler last read. The machine's memory and CPU rules sum them over
    // every live lease on the machine. NULL for a script, a seize, or a driver with host rules off.
    sql: `
ALTER TABLE leases ADD COLUMN memory_expected_bytes INTEGER CHECK (memory_expected_bytes IS NULL OR memory_expected_bytes >= 0);
ALTER TABLE leases ADD COLUMN cores_expected_milli INTEGER CHECK (cores_expected_milli IS NULL OR cores_expected_milli >= 0);
ALTER TABLE leases ADD COLUMN memory_current_bytes INTEGER CHECK (memory_current_bytes IS NULL OR memory_current_bytes >= 0);
`,
  },
  {
    version: 6,
    name: "subscriptions",
    // Operator capsules subscribed to the board (src/transit/subscriptions/): one row per
    // subscriber, and its queue of deliveries not yet accepted by its door, delivered in rowid
    // (insertion) order. Runtime state, so it lives here and never in the preset. `cursor` is the
    // last board event the subscription pass has classified for it. The streak columns hold the
    // current run of failed attempts; `streak_logged` says the pass has written its
    // `subscriber-delivery-failed`, and the `recovered_*` columns hold a logged streak that ended,
    // until the pass writes its `subscriber-delivery-recovered`. No foreign key: unsubscribe
    // deletes a subscriber's deliveries itself.
    sql: `
CREATE TABLE subscribers (
  name               TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^a-z0-9._-]*' AND name GLOB '[a-z0-9]*'),
  door               TEXT NOT NULL CHECK (door GLOB 'http://?*' OR door GLOB 'https://?*'),
  events             TEXT NOT NULL CHECK (json_valid(events) AND json_type(events) = 'array'),
  registered_at      INTEGER NOT NULL,
  registered_by      TEXT NOT NULL CHECK (registered_by <> ''),
  cursor             TEXT CHECK (cursor IS NULL OR cursor GLOB 'evt_*'),
  delivered          INTEGER NOT NULL DEFAULT 0 CHECK (delivered >= 0),
  last_delivery_id   TEXT,
  last_task_id       TEXT,
  last_delivered_at  INTEGER,
  failures           INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  failing_since      INTEGER,
  last_error         TEXT,
  last_failed_at     INTEGER,
  streak_logged      INTEGER NOT NULL DEFAULT 0 CHECK (streak_logged IN (0, 1)),
  recovered_after    INTEGER,
  recovered_attempts INTEGER CHECK (recovered_attempts IS NULL OR recovered_attempts >= 0),
  recovered_card_id  TEXT,
  CHECK ((last_delivery_id IS NULL) = (last_delivered_at IS NULL)),
  CHECK (failing_since IS NOT NULL OR (failures = 0 AND streak_logged = 0)),
  CHECK (recovered_after IS NOT NULL OR (recovered_attempts IS NULL AND recovered_card_id IS NULL))
) STRICT;
CREATE TABLE deliveries (
  name            TEXT NOT NULL,
  delivery_id     TEXT NOT NULL CHECK (delivery_id <> ''),
  event_id        TEXT NOT NULL CHECK (event_id GLOB 'evt_*'),
  card_id         TEXT,
  body            TEXT NOT NULL CHECK (json_valid(body)),
  enqueued_at     INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  PRIMARY KEY (name, delivery_id)
) STRICT;
`,
  },
  {
    version: 7,
    name: "subscriber operators",
    // Operators: `operator` marks a subscriber registered with
    // --operator, which is sent the `escalation` events. Nothing reads or writes
    // `operator_event_id`, `door_silent_since` or `door_probed_at`: they stay NULL, and the
    // migration stays as it was.
    sql: `
ALTER TABLE subscribers ADD COLUMN operator INTEGER NOT NULL DEFAULT 0 CHECK (operator IN (0, 1));
ALTER TABLE subscribers ADD COLUMN operator_event_id TEXT CHECK (operator_event_id IS NULL OR operator_event_id GLOB 'evt_*');
ALTER TABLE subscribers ADD COLUMN door_silent_since INTEGER;
ALTER TABLE subscribers ADD COLUMN door_probed_at INTEGER;
`,
  },
];

/**
 * The machine file (`~/.nexus/transit/machine.sqlite`): one row per (board lease
 * file, daemon id) a Transit driver on this machine has served. It is a registry
 * and a lock for `--max-capsules`, never a copy of a lease: the count is read
 * from the registered lease files themselves.
 */
export const MACHINE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "machine registry",
    sql: `
CREATE TABLE boards (
  lease_file    TEXT NOT NULL CHECK (lease_file <> ''),
  daemon_id     TEXT NOT NULL CHECK (daemon_id GLOB 'dmn_*'),
  registered_at INTEGER NOT NULL,
  PRIMARY KEY (lease_file, daemon_id)
) STRICT;
`,
  },
];

function assertContiguous(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migration "${m.name}" has version ${m.version}, expected ${i + 1}`);
  });
}

export function userVersion(db: MigrationConnection): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function setUserVersion(db: MigrationTarget, version: number): void {
  db.exec(`PRAGMA user_version = ${version}`);
}

/** Runs every migration in one transaction already open on `db`; used when a file is created. */
export function applyAllMigrations(db: MigrationTarget, migrations: readonly Migration[]): void {
  assertContiguous(migrations);
  for (const m of migrations) {
    db.exec(m.sql);
    m.apply?.(db);
  }
  setUserVersion(db, migrations.length);
}

/**
 * Brings an existing file up to date: each migration above the stored
 * user_version runs in its own `BEGIN IMMEDIATE` transaction that also sets
 * user_version, and is skipped if another connection got there first.
 * `beforeCommit` runs as the transaction's last statement once a migration
 * has been applied; the content file records a commit there. Once it has
 * returned, the migration counts as applied even if COMMIT then fails.
 */
export function runPendingMigrations(
  db: MigrationTarget,
  migrations: readonly Migration[],
  beforeCommit?: (m: Migration) => void,
): void {
  assertContiguous(migrations);
  for (const m of migrations) {
    if (userVersion(db) >= m.version) continue;
    db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      if (userVersion(db) < m.version) {
        db.exec(m.sql);
        m.apply?.(db);
        setUserVersion(db, m.version);
        if (beforeCommit) {
          beforeCommit(m);
          committed = true;
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      if (db.inTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // After a doltlite commit point there is nothing left to undo.
        }
      }
      if (!committed) throw err;
    }
  }
}
