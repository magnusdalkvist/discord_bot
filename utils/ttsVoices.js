const db = require("./db");
const { fishVoiceId, fishApiKey } = require("../config");

// Each server has its own voice list (added with /tts add), and each user picks
// a personal voice used for /tts say, entrance greetings and leave messages.
// Users without one get FISH_VOICE_ID (or Fish's default voice).

const listStmt = db.prepare(
  "SELECT fish_id, name, added_by FROM voices WHERE guild_id = ? ORDER BY created_at, rowid",
);
const insertStmt = db.prepare(
  "INSERT INTO voices (guild_id, fish_id, name, added_by, created_at) VALUES (?, ?, ?, ?, ?)",
);
const deleteStmt = db.prepare("DELETE FROM voices WHERE guild_id = ? AND fish_id = ?");

const getUserStmt = db.prepare("SELECT voice_id FROM tts_voice WHERE guild_id = ? AND user_id = ?");
const setUserStmt = db.prepare(
  "INSERT INTO tts_voice (guild_id, user_id, voice_id) VALUES (?, ?, ?) " +
    "ON CONFLICT(guild_id, user_id) DO UPDATE SET voice_id = excluded.voice_id",
);
const removeUserStmt = db.prepare("DELETE FROM tts_voice WHERE guild_id = ? AND user_id = ?");

const VOICE_ID_RE = /^[0-9a-f]{32}$/i;
const normalize = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** @typedef {{name: string, id: string, addedBy: string|null}} Voice */

// guildId -> Voice[]
const cache = new Map();
// Fish id -> title, for ids used directly in tags (looked up on Fish)
const customTitles = new Map();

/** @returns {Voice[]} */
function getVoices(guildId) {
  if (!guildId) return [];
  if (!cache.has(guildId)) {
    cache.set(
      guildId,
      listStmt.all(guildId).map((r) => ({ name: r.name, id: r.fish_id, addedBy: r.added_by })),
    );
  }
  return cache.get(guildId);
}

function getUserVoice(guildId, userId) {
  return getUserStmt.get(guildId, userId)?.voice_id || fishVoiceId;
}

function setUserVoice(guildId, userId, voiceId) {
  if (voiceId) setUserStmt.run(guildId, userId, voiceId);
  else removeUserStmt.run(guildId, userId);
}

function voiceName(voiceId, guildId) {
  return (
    getVoices(guildId).find((v) => v.id === voiceId)?.name ||
    customTitles.get(voiceId) ||
    (voiceId ? `voice ${voiceId.slice(0, 8)}…` : "default")
  );
}

/**
 * Fetch a voice from Fish by id.
 * @returns {Promise<{id: string, title: string}|null>} null if Fish doesn't know it
 */
async function fetchFishVoice(rawId, timeoutMs = 2_000) {
  const id = rawId.toLowerCase();
  const res = await fetch(`https://api.fish.audio/model/${id}`, {
    headers: { Authorization: `Bearer ${fishApiKey}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`Fish voice lookup failed (${res.status})`);
  const data = await res.json();
  return { id, title: (data.title || "").trim() };
}

/**
 * Check a raw Fish voice id exists and remember its title.
 * @returns {Promise<{name: string, id: string}|null>} null if Fish doesn't know it
 */
async function lookupVoiceId(guildId, rawId) {
  const id = rawId.toLowerCase();
  const known = getVoices(guildId).find((v) => v.id === id);
  if (known) return known;
  if (customTitles.has(id)) return { name: customTitles.get(id), id };

  // Must finish inside Discord's 3s reply window
  const fish = await fetchFishVoice(id, 2_000);
  if (!fish) return null;
  const name = fish.title || `voice ${id.slice(0, 8)}…`;
  customTitles.set(id, name);
  return { name, id };
}

/** Add a voice to a server's list. Validate first (see validateVoiceName). */
function addVoice(guildId, name, id, addedBy = null) {
  insertStmt.run(guildId, id.toLowerCase(), name, addedBy, Date.now());
  cache.delete(guildId);
}

function removeVoice(guildId, id) {
  const removed = deleteStmt.run(guildId, id.toLowerCase()).changes > 0;
  cache.delete(guildId);
  return removed;
}

/**
 * Check a name can be used as a [tag] for a new voice.
 * @returns {string|null} error message, or null if it's fine
 */
function validateVoiceName(guildId, name) {
  if (!name) return "The voice needs a name.";
  if (name.length > 40) return "Voice names can be at most 40 characters.";
  if (/[\[\]<>\/]/.test(name)) return "Voice names can't contain [ ] < > or /.";
  if (!normalize(name)) return "The name needs at least one letter or number.";
  if (/^\d+(?:[.,]\d+)?\s*(?:s|sec|secs|seconds?|sek|sekunder)?$/i.test(name.trim())) {
    return "That name looks like a pause tag ([2s]). Pick another.";
  }
  if (VOICE_ID_RE.test(name.trim())) return "The name can't be a voice id.";
  const clash = getVoices(guildId).find((v) => normalize(v.name) === normalize(name));
  if (clash) return `There's already a voice called **${clash.name}**.`;
  return null;
}

/**
 * Find a voice by a speaker name as typed in a script ("Kyle", "mr beast", ...).
 * Exact name wins; otherwise a unique prefix/first-word match.
 * @returns {Voice|null}
 */
function findVoice(guildId, speaker) {
  const s = normalize(speaker);
  if (!s) return null;
  const voices = getVoices(guildId);
  const exact = voices.find((v) => normalize(v.name) === s);
  if (exact) return exact;
  const matches = voices.filter(
    (v) => normalize(v.name).startsWith(s) || v.name.split(/\s+/).some((w) => normalize(w) === s),
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Resolve what a user typed in a voice option: a voice from the list (id or
 * name) or any Fish voice id.
 * @returns {Promise<{name, id}|null>}
 */
async function resolveVoiceInput(guildId, input) {
  const value = input.trim();
  if (VOICE_ID_RE.test(value)) return lookupVoiceId(guildId, value);
  return findVoice(guildId, value);
}

// Autocomplete suggestions for a voice option
function suggestVoices(guildId, query, { includeDefault = false } = {}) {
  const q = normalize(query || "");
  const list = getVoices(guildId)
    .filter((v) => !q || normalize(v.name).includes(q))
    .map((v) => ({ name: v.name, value: v.id }));
  if (VOICE_ID_RE.test((query || "").trim())) {
    list.unshift({ name: `Custom voice id: ${query.trim()}`, value: query.trim() });
  }
  if (includeDefault && (!q || "serverdefault".includes(q))) {
    list.push({ name: "Server default", value: "default" });
  }
  return list.slice(0, 25);
}

module.exports = {
  getVoices,
  addVoice,
  removeVoice,
  validateVoiceName,
  fetchFishVoice,
  VOICE_ID_RE,
  getUserVoice,
  setUserVoice,
  voiceName,
  findVoice,
  lookupVoiceId,
  resolveVoiceInput,
  suggestVoices,
};
