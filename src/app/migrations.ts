import type { Migration } from "../core/db";

export const appMigrations: Migration[] = [
  {
    id: "app:001_init",
    up: `
      CREATE TABLE channels (
        id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'off',
        account_name TEXT,
        account_handle TEXT,
        account_id TEXT,
        last_test_at INTEGER,
        last_error TEXT,
        posting_times TEXT NOT NULL DEFAULT '[]',
        inbox_cursor TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE posts (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        thread TEXT NOT NULL DEFAULT '[]',
        first_comment TEXT,
        scheduled_at INTEGER,
        published_at INTEGER,
        fail_reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_try_at INTEGER,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX posts_sched ON posts (status, scheduled_at);
      CREATE TABLE post_targets (
        post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL,
        text_override TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        remote_id TEXT,
        remote_url TEXT,
        remote_parts TEXT,
        error TEXT,
        published_at INTEGER,
        PRIMARY KEY (post_id, channel_id)
      );
      CREATE TABLE media (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        alt TEXT NOT NULL DEFAULT '',
        file_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE post_media (
        post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        alt TEXT,
        PRIMARY KEY (post_id, media_id)
      );
      CREATE TABLE inbox (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        remote_id TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        post_id TEXT,
        post_text TEXT,
        author_name TEXT NOT NULL,
        author_handle TEXT,
        text TEXT NOT NULL,
        mine INTEGER NOT NULL DEFAULT 0,
        reply_ref TEXT,
        created_at INTEGER NOT NULL,
        read INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0,
        UNIQUE (channel_id, remote_id)
      );
      CREATE INDEX inbox_thread ON inbox (thread_key, created_at);
      CREATE TABLE metrics (
        post_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        impressions INTEGER NOT NULL DEFAULT 0,
        likes INTEGER NOT NULL DEFAULT 0,
        reposts INTEGER NOT NULL DEFAULT 0,
        replies INTEGER NOT NULL DEFAULT 0,
        clicks INTEGER NOT NULL DEFAULT 0,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (post_id, channel_id)
      );
      CREATE TABLE mcp_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_id TEXT,
        token_name TEXT,
        tool TEXT NOT NULL,
        ok INTEGER NOT NULL,
        note TEXT,
        at INTEGER NOT NULL
      );
    `,
  },
  {
    id: "app:002_push",
    up: `
      CREATE TABLE push_subs (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        session_id TEXT,
        created_at INTEGER NOT NULL
      );
    `,
  },
];
