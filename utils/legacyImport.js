const fs = require("node:fs");
const path = require("node:path");
const db = require("./db");
const { dataDir } = require("../config");
const { updateSettings } = require("./guildSettings");
const { addVoice, getVoices, VOICE_ID_RE } = require("./ttsVoices");
const { addSoundFromAudio, findSoundByName, validateSoundName } = require("./sounds");
const { CACHE_DIR } = require("./tts");

// One-time import of data from older versions of the bot, which ran on a single
// server and kept things in files and .env:
//   - sounds/*.mp3 (shared soundboard)      -> sounds table, converted to Opus
//   - data/voices.json (TTS voice list)      -> voices table
//   - the "movienight" JSON blob in kv_store -> movies / movie_nights / movie_polls
//   - TTS_ROLE_ID / SOUNDBOARD_ROLE_ID / TOGGLE_ROLE_ID -> guild_settings
//   - entrance_sounds (by file name)         -> entrance_sound (by sound id)
// Everything goes to one server: LEGACY_GUILD_ID, or the only server found in the
// old data. Each step runs once; a fresh install has nothing to import.

const ROOT = path.join(__dirname, "..");
const LEGACY_SOUNDS_DIR = path.resolve(process.env.LEGACY_SOUNDS_DIR || path.join(ROOT, "sounds"));
const LEGACY_VOICES_FILE = path.join(dataDir, "voices.json");
const AUDIO_EXT = /\.(mp3|wav|ogg|opus|m4a|aac|flac|webm)$/i;

const tableExists = (name) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const done = (step) => db.getKv(`legacy:${step}`) !== null;
const markDone = (step) => db.setKv(`legacy:${step}`, new Date().toISOString());

function readMovieBlob() {
  const raw = db.getKv("movienight");
  return raw ? JSON.parse(raw) : null;
}

function legacySoundFiles() {
  if (!fs.existsSync(LEGACY_SOUNDS_DIR)) return [];
  return fs.readdirSync(LEGACY_SOUNDS_DIR).filter((f) => AUDIO_EXT.test(f));
}

/** The server old data belongs to, or null if there's no way to tell */
function findLegacyGuild() {
  if (process.env.LEGACY_GUILD_ID) return process.env.LEGACY_GUILD_ID;
  const ids = new Set();
  for (const table of ["entrance_sounds", "subscriptions", "entrance_tts", "leave_tts", "tts_voice"]) {
    if (!tableExists(table)) continue;
    for (const row of db.prepare(`SELECT DISTINCT guild_id FROM ${table}`).all()) ids.add(row.guild_id);
  }
  const blob = readMovieBlob();
  for (const n of blob?.nights || []) if (n.guildId) ids.add(n.guildId);
  for (const e of Object.values(blob?.pendingEvents || {})) if (e.guildId) ids.add(e.guildId);
  return ids.size === 1 ? [...ids][0] : null;
}

function importSettings(guildId) {
  if (done("settings")) return;
  // Old versions always auto-joined voice; keep doing that on the old server
  updateSettings(guildId, {
    autoJoin: true,
    ttsRoleId: process.env.TTS_ROLE_ID || null,
    soundboardRoleId: process.env.SOUNDBOARD_ROLE_ID || null,
    voteRoleId: process.env.TOGGLE_ROLE_ID || null,
  });
  markDone("settings");
  console.log(`Legacy import: settings for server ${guildId} (roles from .env, auto-join on)`);
}

function importVoices(guildId) {
  if (!fs.existsSync(LEGACY_VOICES_FILE)) return;
  const list = JSON.parse(fs.readFileSync(LEGACY_VOICES_FILE, "utf8"));
  let added = 0;
  db.transaction(() => {
    for (const v of list) {
      if (!v?.name || !VOICE_ID_RE.test(v.id || "")) continue;
      if (getVoices(guildId).some((existing) => existing.id === v.id.toLowerCase())) continue;
      addVoice(guildId, v.name, v.id);
      added++;
    }
  })();
  fs.renameSync(LEGACY_VOICES_FILE, `${LEGACY_VOICES_FILE}.imported`);
  console.log(`Legacy import: ${added} voices`);
}

function importMovieNight(guildId) {
  const blob = readMovieBlob();
  if (!blob) return;
  const insertMovie = db.prepare(
    "INSERT INTO movies (guild_id, imdb_id, title, watched, suggested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertNight = db.prepare(
    "INSERT OR IGNORE INTO movie_nights (event_id, guild_id, channel_id, imdb_id, title, suggested_by, status, " +
      "start_time, rating_poll_message_id, rating_score, rating_votes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertPoll = db.prepare(
    "INSERT OR IGNORE INTO movie_polls (guild_id, channel_id, message_id, created_by) VALUES (?, ?, ?, ?)",
  );

  db.transaction(() => {
    const movies = blob.movies || [];
    // Keep the old order (it decides what "undo" removes)
    const base = Date.now() - movies.length * 1000;
    movies.forEach((m, i) => {
      if (!m?.movieId) return;
      insertMovie.run(guildId, m.movieId, m.movieName || m.movieId, m.watched ? 1 : 0, m.suggestedByUserId ?? null, base + i * 1000);
    });

    for (const n of blob.nights || []) {
      const watched = movies.some((m) => m.movieId === n.movieId && m.watched);
      const rated = n.ratingVotes != null && n.ratingVotes > 0;
      insertNight.run(
        n.eventId,
        n.guildId || guildId,
        n.channelId ?? null,
        n.movieId,
        n.movieName || n.movieId,
        n.suggestedByUserId ?? null,
        watched || rated ? "ended" : "started",
        n.startTime ?? null,
        n.ratingPollMessageId ?? null,
        rated ? n.ratingScore : null,
        rated ? n.ratingVotes : null,
      );
    }

    for (const [eventId, e] of Object.entries(blob.pendingEvents || {})) {
      const movie = movies.find((m) => m.movieId === e.movieId);
      insertNight.run(eventId, e.guildId || guildId, e.channelId ?? null, e.movieId, e.movieName || e.movieId,
        movie?.suggestedByUserId ?? null, "scheduled", null, null, null, null);
    }

    // The old data didn't store the poll's channel; "" means "the channel /movienight start is used in"
    if (blob.activePollId && blob.activePollCreatedByUserId) {
      insertPoll.run(guildId, "", blob.activePollId, blob.activePollCreatedByUserId);
    }

    db.setKv("movienight.imported", JSON.stringify(blob));
    db.prepare("DELETE FROM kv_store WHERE key = 'movienight'").run();
  })();
  console.log(
    `Legacy import: movie night (${blob.movies?.length ?? 0} movies, ${blob.nights?.length ?? 0} nights)`,
  );
}

async function importSounds(guildId) {
  if (done("sounds")) return;
  const files = legacySoundFiles();
  if (!files.length) return;
  console.log(`Legacy import: converting ${files.length} sounds from ${LEGACY_SOUNDS_DIR}, this takes a moment...`);

  let added = 0;
  let next = 0;
  const failed = [];
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      // Names become [tags], so brackets are dropped
      const name = file.replace(AUDIO_EXT, "").replace(/[[\]<>{}]/g, "").trim().slice(0, 32);
      if (findSoundByName(guildId, name)) continue; // imported by an earlier, interrupted run
      if (validateSoundName(guildId, name)) {
        failed.push(file);
        continue;
      }
      try {
        // No length limit: these were already on the soundboard
        await addSoundFromAudio(guildId, name, path.join(LEGACY_SOUNDS_DIR, file), { maxSeconds: null });
        added++;
      } catch (error) {
        console.error(`Legacy import: couldn't convert ${file}:`, error.message);
        failed.push(file);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));

  markDone("sounds");
  console.log(`Legacy import: ${added} sounds added${failed.length ? `, skipped: ${failed.join(", ")}` : ""}`);
}

// Old entrance sounds point at file names; the new table points at sound ids
function migrateEntranceSounds() {
  if (!tableExists("entrance_sounds")) return;
  // Wait until the sounds are imported, or the links would be lost
  if (!done("sounds") && legacySoundFiles().length) return;
  const rows = db.prepare("SELECT guild_id, user_id, sound_file FROM entrance_sounds").all();
  const insert = db.prepare("INSERT OR IGNORE INTO entrance_sound (guild_id, user_id, sound_id) VALUES (?, ?, ?)");
  let moved = 0;
  db.transaction(() => {
    for (const row of rows) {
      const name = row.sound_file.replace(AUDIO_EXT, "").replace(/[[\]<>{}]/g, "").trim().slice(0, 32);
      const sound = findSoundByName(row.guild_id, name);
      if (sound) moved += insert.run(row.guild_id, row.user_id, sound.id).changes;
    }
    db.exec("DROP TABLE entrance_sounds");
  })();
  console.log(`Legacy import: ${moved} of ${rows.length} entrance sounds`);
}

// TTS clips used to be cached as mp3; they're Ogg/Opus now and get regenerated
function clearOldTtsCache() {
  if (done("tts-cache")) return;
  let removed = 0;
  for (const f of fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []) {
    if (f.endsWith(".mp3")) {
      fs.rmSync(path.join(CACHE_DIR, f), { force: true });
      removed++;
    }
  }
  markDone("tts-cache");
  if (removed) console.log(`Legacy import: removed ${removed} old mp3 TTS clips from the cache`);
}

async function importLegacyData() {
  clearOldTtsCache();

  const needsGuild =
    !done("settings") ||
    fs.existsSync(LEGACY_VOICES_FILE) ||
    readMovieBlob() ||
    (!done("sounds") && legacySoundFiles().length);
  const hasOldData =
    fs.existsSync(LEGACY_VOICES_FILE) || readMovieBlob() || legacySoundFiles().length || tableExists("entrance_sounds");
  if (!needsGuild || !hasOldData) {
    migrateEntranceSounds();
    return;
  }

  const guildId = findLegacyGuild();
  if (!guildId) {
    if (fs.existsSync(LEGACY_VOICES_FILE) || readMovieBlob() || (!done("sounds") && legacySoundFiles().length)) {
      console.warn(
        "Legacy import: found data from an older version but can't tell which server it belongs to. " +
          "Set LEGACY_GUILD_ID in .env to import it.",
      );
    }
    migrateEntranceSounds();
    return;
  }

  importSettings(guildId);
  importVoices(guildId);
  importMovieNight(guildId);
  await importSounds(guildId);
  migrateEntranceSounds();
}

module.exports = { importLegacyData };
