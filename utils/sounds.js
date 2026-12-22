const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const db = require("./db");
const { dataDir, soundMaxSeconds, soundLimitPerGuild } = require("../config");
const { toOpus, audioSeconds } = require("./audio");

// Each server has its own soundboard, plus a second board for clips saved from
// /tts say. Both boards share one table (so ids, stats and buttons work the same)
// and one set of names (so a [name] tag always means one sound).
const BOARDS = ["sound", "tts"];
// Sounds are rows in the database; the audio
// is stored as Ogg/Opus in data/sounds/<guild>/<id>.ogg, so names never touch
// the file system and a sound keeps its id when others are added or removed.

const SOUNDS_DIR = path.join(dataDir, "sounds");
const TMP_DIR = path.join(dataDir, "tmp");
const MAX_NAME_LENGTH = 32;

const listStmt = db.prepare(
  "SELECT id, name, file, duration, uploaded_by, board FROM sounds WHERE guild_id = ? ORDER BY name COLLATE NOCASE",
);
const insertStmt = db.prepare(
  "INSERT INTO sounds (guild_id, name, file, duration, uploaded_by, board, created_at) VALUES (?, ?, '', ?, ?, ?, ?)",
);
const setFileStmt = db.prepare("UPDATE sounds SET file = ? WHERE id = ?");
const deleteStmt = db.prepare("DELETE FROM sounds WHERE id = ? AND guild_id = ?");
const countStmt = db.prepare("SELECT COUNT(*) AS n FROM sounds WHERE guild_id = ? AND board = ?");

/**
 * @typedef {{id: number, name: string, file: string, duration: number|null, uploadedBy: string|null,
 *   board: "sound"|"tts"}} Sound
 */

// guildId -> { list: Sound[] (both boards), byId: Map, byName: Map }
const cache = new Map();

const normName = (name) => name.toLowerCase().replace(/\s+/g, " ").trim();

function load(guildId) {
  let entry = cache.get(guildId);
  if (!entry) {
    const list = listStmt.all(guildId).map((r) => ({
      id: r.id,
      name: r.name,
      file: path.join(SOUNDS_DIR, r.file),
      duration: r.duration,
      uploadedBy: r.uploaded_by,
      board: r.board,
    }));
    entry = {
      list,
      byId: new Map(list.map((s) => [s.id, s])),
      byName: new Map(list.map((s) => [normName(s.name), s])),
    };
    cache.set(guildId, entry);
  }
  return entry;
}

/**
 * The sounds of one board, sorted by name.
 * @param {"sound"|"tts"} [board] - the normal soundboard or saved TTS clips
 * @returns {Sound[]}
 */
const listSounds = (guildId, board = "sound") => load(guildId).list.filter((s) => s.board === board);
/** Any board. @returns {Sound|undefined} */
const getSound = (guildId, id) => load(guildId).byId.get(Number(id));
/** Case-insensitive exact name match, any board. @returns {Sound|undefined} */
const findSoundByName = (guildId, name) => load(guildId).byName.get(normName(name));

/** @returns {string|null} what's wrong with the name, or null */
function validateSoundName(guildId, name) {
  if (!name || !name.trim()) return "The sound needs a name.";
  if (name.length > MAX_NAME_LENGTH) return `Sound names can be at most ${MAX_NAME_LENGTH} characters.`;
  // Brackets would clash with TTS tags like [fart]
  if (/[[\]<>{}\p{Cc}]/u.test(name)) return "Sound names can't contain [ ] < > { } or control characters.";
  if (findSoundByName(guildId, name)) return `There's already a sound called "${name.trim()}".`;
  return null;
}

/** Each board has its own limit. @returns {string|null} */
function checkLimit(guildId, board = "sound") {
  if (countStmt.get(guildId, board).n >= soundLimitPerGuild) {
    return board === "tts"
      ? `The TTS soundboard is full (${soundLimitPerGuild} clips). Delete some with \`/tts delete\` first.`
      : `This server has reached the limit of ${soundLimitPerGuild} sounds. Delete some first.`;
  }
  return null;
}

// Insert the row first so the file can be named after its id
function insertSound(guildId, name, { duration, uploadedBy, board = "sound" }, writeFile) {
  if (!BOARDS.includes(board)) throw new Error(`Unknown board ${board}`);
  const id = Number(
    insertStmt.run(guildId, name.trim(), duration ?? null, uploadedBy ?? null, board, Date.now()).lastInsertRowid,
  );
  const relative = path.join(guildId, `${id}.ogg`);
  try {
    fs.mkdirSync(path.join(SOUNDS_DIR, guildId), { recursive: true });
    writeFile(path.join(SOUNDS_DIR, relative));
    setFileStmt.run(relative, id);
  } catch (error) {
    deleteStmt.run(id, guildId);
    throw error;
  }
  cache.delete(guildId);
  return getSound(guildId, id);
}

/**
 * Convert an audio file and add it to the soundboard. Validate the name first.
 * @param {string} guildId
 * @param {string} name
 * @param {string} inputPath - any audio/video file ffmpeg can read
 * @param {{uploadedBy?: string, maxSeconds?: number}} [opts]
 * @returns {Promise<{sound: Sound, trimmed: boolean}>}
 */
async function addSoundFromAudio(guildId, name, inputPath, { uploadedBy, maxSeconds = soundMaxSeconds } = {}) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const tmp = path.join(TMP_DIR, `${crypto.randomUUID()}.ogg`);
  try {
    const { inputSeconds, seconds } = await toOpus(inputPath, tmp, { maxSeconds });
    const sound = insertSound(guildId, name, { duration: seconds, uploadedBy }, (dest) => fs.renameSync(tmp, dest));
    return { sound, trimmed: maxSeconds != null && inputSeconds != null && inputSeconds > maxSeconds };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Add an already converted Ogg/Opus file (e.g. a TTS clip) under a new name.
 * @param {{uploadedBy?: string, board?: "sound"|"tts"}} [opts]
 * @returns {Promise<Sound>}
 */
async function addSoundFromOpus(guildId, name, oggPath, { uploadedBy, board } = {}) {
  const duration = await audioSeconds(oggPath).catch(() => null);
  return insertSound(guildId, name, { uploadedBy, board, duration }, (dest) => fs.copyFileSync(oggPath, dest));
}

/** @returns {boolean} whether it existed */
function deleteSound(guildId, id) {
  const sound = getSound(guildId, id);
  if (!sound) return false;
  deleteStmt.run(sound.id, guildId);
  cache.delete(guildId);
  fs.rmSync(sound.file, { force: true });
  return true;
}

// Favourites: each person's own short list of sounds
const favListStmt = db.prepare("SELECT sound_id FROM favorite_sounds WHERE guild_id = ? AND user_id = ?");
const favAddStmt = db.prepare(
  "INSERT OR IGNORE INTO favorite_sounds (guild_id, user_id, sound_id, created_at) VALUES (?, ?, ?, ?)",
);
const favRemoveStmt = db.prepare("DELETE FROM favorite_sounds WHERE guild_id = ? AND user_id = ? AND sound_id = ?");

/** @returns {Sound[]} sorted by name */
function listFavorites(guildId, userId) {
  const ids = new Set(favListStmt.all(guildId, userId).map((r) => r.sound_id));
  return listSounds(guildId).filter((s) => ids.has(s.id));
}

/** Add a sound to someone's favourites, or remove it if it's there. @returns {boolean} whether it's a favourite now */
function toggleFavorite(guildId, userId, soundId) {
  if (favRemoveStmt.run(guildId, userId, soundId).changes > 0) return false;
  favAddStmt.run(guildId, userId, soundId, Date.now());
  return true;
}

/** Autocomplete choices for a sound option (value = id) */
function suggestSounds(guildId, query, filter = () => true, board = "sound") {
  const q = normName(query || "");
  return listSounds(guildId, board)
    .filter((s) => filter(s) && (!q || normName(s.name).includes(q)))
    .slice(0, 25)
    .map((s) => ({ name: s.name, value: String(s.id) }));
}

module.exports = {
  listSounds,
  getSound,
  findSoundByName,
  validateSoundName,
  checkLimit,
  addSoundFromAudio,
  addSoundFromOpus,
  deleteSound,
  suggestSounds,
  listFavorites,
  toggleFavorite,
  SOUNDS_DIR,
  TMP_DIR,
  MAX_NAME_LENGTH,
};
