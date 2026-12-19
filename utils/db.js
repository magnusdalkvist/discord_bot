const path = require("node:path");
const fs = require("node:fs");
const Database = require("better-sqlite3");
const { dbPath } = require("../config");

if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Schema migrations, run in order. PRAGMA user_version stores how many have run.
// Never edit a migration that has shipped: add a new one.
const MIGRATIONS = [
  // 1: the original tables (databases from before versioning already have them)
  `
  CREATE TABLE IF NOT EXISTS entrance_sounds (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    sound_file TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    guild_id TEXT NOT NULL,
    subscriber_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, subscriber_id, target_id)
  );
  CREATE TABLE IF NOT EXISTS entrance_tts (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    template TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS leave_tts (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    template TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS tts_voice (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    voice_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,

  // 2: everything per server, in tables instead of files and JSON blobs
  `
  CREATE TABLE guild_settings (
    guild_id TEXT PRIMARY KEY,
    tts_role_id TEXT,
    soundboard_role_id TEXT,
    vote_role_id TEXT,
    auto_join INTEGER NOT NULL DEFAULT 0,
    movie_location TEXT
  );

  CREATE TABLE feature_bans (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    feature TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id, feature)
  );

  CREATE TABLE sounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    file TEXT NOT NULL,
    duration REAL,
    uploaded_by TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (guild_id, name)
  );

  CREATE TABLE entrance_sound (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    sound_id INTEGER NOT NULL REFERENCES sounds(id) ON DELETE CASCADE,
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE TABLE voices (
    guild_id TEXT NOT NULL,
    fish_id TEXT NOT NULL,
    name TEXT NOT NULL,
    added_by TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, fish_id)
  );

  CREATE TABLE movies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    title TEXT NOT NULL,
    watched INTEGER NOT NULL DEFAULT 0,
    suggested_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX movies_by_guild ON movies (guild_id, watched);

  CREATE TABLE movie_polls (
    guild_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_by TEXT NOT NULL
  );

  -- One row per scheduled event: scheduled -> started -> ended
  CREATE TABLE movie_nights (
    event_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT,
    imdb_id TEXT NOT NULL,
    title TEXT NOT NULL,
    suggested_by TEXT,
    status TEXT NOT NULL DEFAULT 'scheduled',
    start_time INTEGER,
    rating_poll_channel_id TEXT,
    rating_poll_message_id TEXT,
    rating_poll_ends_at INTEGER,
    rating_score REAL,
    rating_votes INTEGER
  );
  CREATE INDEX movie_nights_by_guild ON movie_nights (guild_id, start_time);
  `,

  // 3: /votekick and /voterole were removed
  `
  ALTER TABLE guild_settings DROP COLUMN vote_role_id;
  `,
];

function migrate() {
  const current = db.pragma("user_version", { simple: true });
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]);
      db.pragma(`user_version = ${version + 1}`);
    })();
    console.log(`Database migrated to version ${version + 1}`);
  }
}

migrate();

const getKvStmt = db.prepare("SELECT value FROM kv_store WHERE key = ?");
const setKvStmt = db.prepare(
  "INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
);
db.getKv = (key) => getKvStmt.get(key)?.value ?? null;
db.setKv = (key, value) => setKvStmt.run(key, value);

module.exports = db;
