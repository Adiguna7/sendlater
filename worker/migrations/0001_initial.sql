CREATE TABLE users (
    id TEXT PRIMARY KEY NOT NULL,
    github_id INTEGER NOT NULL UNIQUE,
    github_login TEXT NOT NULL,
    notification_topic TEXT,
    github_tokens_encrypted BLOB,
    access_expires_at INTEGER,
    refresh_expires_at INTEGER,
    created INTEGER NOT NULL
) STRICT;

CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash BLOB NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    expires_at INTEGER NOT NULL,
    created INTEGER NOT NULL
) STRICT;

CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE scheduled_actions (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    api_version TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('github_issue_comment', 'github_pull_request_review')),
    payload_encrypted BLOB NOT NULL,
    send_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled' CHECK (
        status IN ('scheduled', 'processing', 'succeeded', 'skipped', 'failed', 'canceled')
    ),
    created INTEGER NOT NULL,
    qstash_message_id TEXT UNIQUE,
    canceled_at INTEGER,
    cancellation_reason TEXT,
    skip_reason TEXT CHECK (skip_reason IN ('target_closed', 'pending_review_not_found', 'new_commits')),
    last_error TEXT CHECK (last_error IS NULL OR json_valid(last_error)),
    result TEXT CHECK (result IS NULL OR json_valid(result))
) STRICT;

CREATE INDEX actions_user_page ON scheduled_actions(user_id, created DESC, id DESC);
CREATE INDEX actions_user_status_page ON scheduled_actions(user_id, status, created DESC, id DESC);
