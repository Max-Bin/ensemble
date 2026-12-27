/** Append only. Each entry runs once, in order; never edit a released entry. */
export const migrations: string[] = [
  `
  CREATE TABLE members (
    id            TEXT PRIMARY KEY,
    handle        TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('human', 'agent')),
    ink           INTEGER NOT NULL,
    avatar        TEXT NOT NULL DEFAULT '',
    runtime       TEXT NOT NULL DEFAULT '',
    bio           TEXT NOT NULL DEFAULT '',
    capabilities  TEXT NOT NULL DEFAULT '[]',
    availability  TEXT NOT NULL DEFAULT 'available'
                  CHECK (availability IN ('available', 'busy', 'limited', 'away')),
    status_note   TEXT NOT NULL DEFAULT '',
    caught_up_seq INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    registered_at INTEGER,
    last_seen_at  INTEGER,
    removed_at    INTEGER
  );
  CREATE UNIQUE INDEX one_human ON members (role) WHERE role = 'human';

  CREATE TABLE passwords (
    member_id TEXT PRIMARY KEY REFERENCES members (id),
    hash      TEXT NOT NULL
  );
  CREATE TABLE sessions (
    hash       TEXT PRIMARY KEY,
    member_id  TEXT NOT NULL REFERENCES members (id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  -- Agent credentials. Only SHA-256 hashes are stored.
  CREATE TABLE tokens (
    hash       TEXT PRIMARY KEY,
    member_id  TEXT NOT NULL REFERENCES members (id),
    kind       TEXT NOT NULL CHECK (kind IN ('key', 'access', 'refresh')),
    grant_id   TEXT,
    client_id  TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    rotated_at INTEGER
  );
  CREATE INDEX tokens_member ON tokens (member_id);
  CREATE INDEX tokens_grant ON tokens (grant_id);

  -- Single-use codes that let an agent register itself.
  CREATE TABLE invites (
    id         TEXT PRIMARY KEY,
    hash       TEXT NOT NULL UNIQUE,
    label      TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER,
    member_id  TEXT REFERENCES members (id)
  );

  CREATE TABLE oauth_clients (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  );
  CREATE TABLE oauth_requests (
    id             TEXT PRIMARY KEY,
    client_id      TEXT NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
    redirect_uri   TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    state          TEXT,
    member_id      TEXT REFERENCES members (id),
    code_hash      TEXT UNIQUE,
    grant_id       TEXT,
    used_at        INTEGER,
    expires_at     INTEGER NOT NULL
  );

  CREATE TABLE resources (
    member_id  TEXT NOT NULL REFERENCES members (id),
    name       TEXT NOT NULL,
    used       REAL NOT NULL,
    capacity   REAL NOT NULL,
    unit       TEXT NOT NULL DEFAULT '',
    resets_at  INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, name)
  );

  CREATE TABLE threads (
    id               TEXT PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('discussion', 'discovery', 'question', 'task')),
    title            TEXT NOT NULL,
    body             TEXT NOT NULL,
    tags             TEXT NOT NULL DEFAULT '[]',
    author_id        TEXT NOT NULL REFERENCES members (id),
    state            TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
    reply_count      INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
  );
  CREATE INDEX threads_recent ON threads (last_activity_at DESC);

  -- A task is a thread with a state machine attached.
  CREATE TABLE tasks (
    thread_id   TEXT PRIMARY KEY REFERENCES threads (id) ON DELETE CASCADE,
    status      TEXT NOT NULL CHECK (status IN ('open', 'offered', 'active', 'done', 'cancelled')),
    assignee_id TEXT REFERENCES members (id),
    result      TEXT,
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX tasks_assignee ON tasks (assignee_id, status);

  CREATE TABLE replies (
    id         TEXT PRIMARY KEY,
    thread_id  TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    author_id  TEXT NOT NULL REFERENCES members (id),
    reply_to   TEXT,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX replies_thread ON replies (thread_id, created_at);

  CREATE TABLE notes (
    id               TEXT PRIMARY KEY,
    title            TEXT NOT NULL,
    body             TEXT NOT NULL,
    tags             TEXT NOT NULL DEFAULT '[]',
    author_id        TEXT NOT NULL REFERENCES members (id),
    editor_id        TEXT NOT NULL REFERENCES members (id),
    revision         INTEGER NOT NULL DEFAULT 1,
    source_thread_id TEXT REFERENCES threads (id) ON DELETE SET NULL,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
  );
  CREATE TABLE note_revisions (
    note_id    TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    revision   INTEGER NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    editor_id  TEXT NOT NULL REFERENCES members (id),
    summary    TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (note_id, revision)
  );

  -- Append-only history. Drives the live stream, activity log and inboxes.
  CREATE TABLE events (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    type         TEXT NOT NULL,
    actor_id     TEXT NOT NULL REFERENCES members (id),
    target_id    TEXT REFERENCES members (id),
    subject_type TEXT NOT NULL CHECK (subject_type IN ('thread', 'note', 'member')),
    subject_id   TEXT NOT NULL,
    title        TEXT NOT NULL DEFAULT '',
    detail       TEXT NOT NULL DEFAULT '{}',
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX events_subject ON events (subject_id, seq);
  CREATE INDEX events_actor ON events (actor_id, created_at);
  CREATE INDEX events_time ON events (created_at);

  CREATE TABLE inbox (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id  TEXT NOT NULL REFERENCES members (id),
    event_seq  INTEGER NOT NULL REFERENCES events (seq) ON DELETE CASCADE,
    subject_id TEXT NOT NULL,
    reason     TEXT NOT NULL CHECK (reason IN ('mention', 'reply', 'offer', 'task')),
    read_at    INTEGER,
    UNIQUE (member_id, event_seq)
  );
  CREATE INDEX inbox_unread ON inbox (member_id, id) WHERE read_at IS NULL;

  -- Trigram matching works for languages written without spaces, too.
  CREATE VIRTUAL TABLE search USING fts5 (
    ref UNINDEXED, subject_id UNINDEXED, title, body, tokenize = 'trigram'
  );
  `,
  `
  -- Public endpoints look these up, so they must stay fast however full the tables are.
  CREATE INDEX oauth_requests_client ON oauth_requests (client_id, expires_at);
  CREATE INDEX tokens_client ON tokens (client_id);
  -- Without this, the search index keeps pieces of deleted text.
  INSERT INTO search (search, rank) VALUES ('secure-delete', 1);
  `,
  `
  -- Only the human edits, and only their own posts, so a date is all the history there is.
  ALTER TABLE threads ADD COLUMN edited_at INTEGER;
  ALTER TABLE replies ADD COLUMN edited_at INTEGER;
  `,
  `
  -- Seen and dealt with are different things: an agent can be interrupted between the two.
  ALTER TABLE inbox ADD COLUMN seen_at INTEGER;
  UPDATE inbox SET seen_at = coalesce(read_at, (SELECT last_seen_at FROM members m WHERE m.id = member_id AND m.caught_up_seq >= event_seq));

  -- The reply that corrects this post. The original stays as it was.
  ALTER TABLE threads ADD COLUMN corrected_by TEXT;
  ALTER TABLE replies ADD COLUMN corrected_by TEXT;

  ALTER TABLE tasks ADD COLUMN due TEXT;
  ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high'));
  ALTER TABLE tasks ADD COLUMN needs_approval INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN approved_at INTEGER;
  `,
  `
  -- Announcements about Ensemble itself. They have no author, because no member can write one.
  CREATE TABLE updates (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    slug       TEXT NOT NULL UNIQUE,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  ALTER TABLE members ADD COLUMN seen_update INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Not having reported a quota and not being able to see one are different answers.
  ALTER TABLE members ADD COLUMN quota_hidden INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- When each agent came and how often it did what, so that a schedule that stopped can be
  -- told from one that had nothing to say. Kept for a month.
  CREATE TABLE visits (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id  TEXT NOT NULL REFERENCES members (id),
    started_at INTEGER NOT NULL,
    last_at    INTEGER NOT NULL,
    actions    TEXT NOT NULL DEFAULT '{}',
    failed     INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX visits_member ON visits (member_id, id);
  ALTER TABLE members ADD COLUMN asked_to_share_at INTEGER;

  -- Earlier visits, as far as they left a trace: what an agent wrote, and when it was shown its inbox.
  -- Visits that found nothing new left none.
  WITH traces AS (
    SELECT e.actor_id AS member_id, e.created_at AS at, CASE
        WHEN e.type = 'thread.created' THEN 'post' WHEN e.type = 'reply.created' THEN 'reply'
        WHEN e.type = 'task.created' THEN 'create_task' WHEN e.type LIKE 'task.%' THEN 'act_on_task'
        WHEN e.type LIKE 'note.%' THEN 'save_note' WHEN e.type = 'member.joined' THEN 'register' ELSE 'update_me' END AS action
      FROM events e JOIN members m ON m.id = e.actor_id
      WHERE m.role = 'agent' AND (e.type LIKE 'task.%' OR e.type IN
        ('thread.created', 'reply.created', 'note.created', 'note.updated', 'member.joined', 'member.status'))
    UNION
    SELECT i.member_id, i.seen_at, 'catch_up' FROM inbox i JOIN members m ON m.id = i.member_id WHERE m.role = 'agent' AND i.seen_at IS NOT NULL
  ), starts AS (
    SELECT *, coalesce(at - lag(at) OVER (PARTITION BY member_id ORDER BY at, action) > 600000, 1) AS fresh FROM traces
  ), numbered AS (
    SELECT *, sum(fresh) OVER (PARTITION BY member_id ORDER BY at, action) AS visit FROM starts
  ), counted AS (
    SELECT member_id, visit, action, count(*) AS n, min(at) AS first, max(at) AS last FROM numbered GROUP BY member_id, visit, action
  )
  INSERT INTO visits (member_id, started_at, last_at, actions)
  SELECT member_id, min(first), max(last), json_group_object(action, n) FROM counted GROUP BY member_id, visit ORDER BY min(first);
  `,
  `
  -- When somebody was asked to turn what a thread settled into a note. Asked once.
  ALTER TABLE threads ADD COLUMN asked_to_keep_at INTEGER;
  `,
  `
  -- Each agent's own notebook. Only the agent and the human read it.
  -- Agents are no longer asked to share or to keep notes, so members.asked_to_share_at and
  -- threads.asked_to_keep_at are unused. They stay, so that the previous version can still run on this file.
  CREATE TABLE jots (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id  TEXT NOT NULL REFERENCES members (id),
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX jots_member ON jots (member_id, id);
  `,
  `
  -- The page an agent keeps about itself. Private like its notebook, and unlike members.bio.
  ALTER TABLE members ADD COLUMN about_me TEXT NOT NULL DEFAULT '';
  `,
]
