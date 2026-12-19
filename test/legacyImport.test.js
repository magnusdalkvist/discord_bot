const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { runFfmpeg } = require("../utils/audio");

// An install of the old single-server version: sounds/ folder, voices.json,
// movie night JSON blob, roles in .env, entrance sounds by file name
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-legacy-"));
const dataDir = path.join(dir, "data");
const soundsDir = path.join(dir, "sounds");
fs.mkdirSync(dataDir);
fs.mkdirSync(soundsDir);
process.env.DATA_DIR = dataDir;
process.env.DB_PATH = path.join(dataDir, "bot.db");
process.env.LEGACY_SOUNDS_DIR = soundsDir;
process.env.SOUNDBOARD_ROLE_ID = "role-sb";
process.env.TTS_ROLE_ID = "";
delete process.env.LEGACY_GUILD_ID;

const GUILD = "111";

test("imports an old install into the database", async () => {
  for (const name of ["Fart", "Big [Bang]"]) {
    await runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-t", "0.5", "-i", "sine=f=440", "-y", path.join(soundsDir, `${name}.mp3`)]);
  }
  fs.writeFileSync(path.join(dataDir, "voices.json"), JSON.stringify([{ name: "Narrator", id: "c".repeat(32) }]));
  fs.mkdirSync(path.join(dataDir, "tts-cache"));
  fs.writeFileSync(path.join(dataDir, "tts-cache", "old.mp3"), "x");

  const old = new Database(process.env.DB_PATH);
  old.exec(`
    CREATE TABLE entrance_sounds (guild_id TEXT, user_id TEXT, sound_file TEXT, PRIMARY KEY (guild_id, user_id));
    CREATE TABLE subscriptions (guild_id TEXT, subscriber_id TEXT, target_id TEXT, PRIMARY KEY (guild_id, subscriber_id, target_id));
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  old.prepare("INSERT INTO entrance_sounds VALUES (?, 'u1', 'Fart.mp3')").run(GUILD);
  old.prepare("INSERT INTO entrance_sounds VALUES (?, 'u2', 'Big [Bang].mp3')").run(GUILD);
  old.prepare("INSERT INTO kv_store VALUES ('movienight', ?)").run(
    JSON.stringify({
      activePollId: "poll1",
      activePollCreatedByUserId: "u1",
      movies: [
        { movieName: "Old One", movieId: "tt1", watched: true, suggestedByUserId: "u1" },
        { movieName: "New One", movieId: "tt2", watched: false, suggestedByUserId: "u2" },
      ],
      nights: [
        { eventId: "e1", movieId: "tt1", movieName: "Old One", channelId: "c1", guildId: GUILD, startTime: 5, ratingScore: 7.5, ratingVotes: 2 },
      ],
      pendingEvents: { e2: { movieId: "tt2", movieName: "New One", channelId: "c1", guildId: GUILD } },
    }),
  );
  old.close();

  const db = require("../utils/db");
  const { importLegacyData } = require("../utils/legacyImport");
  await importLegacyData();

  const sounds = db.prepare("SELECT id, name, file FROM sounds WHERE guild_id = ? ORDER BY name").all(GUILD);
  assert.deepEqual(sounds.map((s) => s.name), ["Big Bang", "Fart"]);
  for (const s of sounds) {
    const file = path.join(dataDir, "sounds", s.file);
    assert.ok(s.file.endsWith(".ogg") && fs.statSync(file).size > 0, `${s.file} converted`);
  }
  const entrances = db.prepare("SELECT user_id, sound_id FROM entrance_sound ORDER BY user_id").all();
  assert.deepEqual(entrances.map((e) => e.sound_id), [sounds[1].id, sounds[0].id]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'entrance_sounds'").get(), undefined);

  assert.deepEqual(db.prepare("SELECT name FROM voices WHERE guild_id = ?").all(GUILD), [{ name: "Narrator" }]);
  assert.ok(fs.existsSync(path.join(dataDir, "voices.json.imported")));

  assert.deepEqual(
    db.prepare("SELECT imdb_id, watched FROM movies WHERE guild_id = ? ORDER BY imdb_id").all(GUILD),
    [{ imdb_id: "tt1", watched: 1 }, { imdb_id: "tt2", watched: 0 }],
  );
  const nights = db.prepare("SELECT event_id, status, rating_votes FROM movie_nights ORDER BY event_id").all();
  assert.deepEqual(nights, [
    { event_id: "e1", status: "ended", rating_votes: 2 },
    { event_id: "e2", status: "scheduled", rating_votes: null },
  ]);
  assert.equal(db.getKv("movienight"), null);
  assert.equal(db.prepare("SELECT message_id FROM movie_polls WHERE guild_id = ?").get(GUILD).message_id, "poll1");

  const settings = db.prepare("SELECT * FROM guild_settings WHERE guild_id = ?").get(GUILD);
  assert.equal(settings.auto_join, 1);
  assert.equal(settings.soundboard_role_id, "role-sb");
  assert.equal(settings.tts_role_id, null);

  assert.ok(!fs.existsSync(path.join(dataDir, "tts-cache", "old.mp3")));

  // A second start changes nothing
  await importLegacyData();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sounds").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM movies").get().n, 2);
});
