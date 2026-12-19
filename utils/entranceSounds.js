const db = require("./db");
const { getSound } = require("./sounds");

// A user has at most ONE entrance: either a soundboard sound (entrance_sound)
// or a TTS greeting (entrance_tts). Setting one clears the other.
// Deleting a sound removes it as anyone's entrance (ON DELETE CASCADE).

const getSoundStmt = db.prepare("SELECT sound_id FROM entrance_sound WHERE guild_id = ? AND user_id = ?");
const setSoundStmt = db.prepare(
  "INSERT INTO entrance_sound (guild_id, user_id, sound_id) VALUES (?, ?, ?) " +
    "ON CONFLICT(guild_id, user_id) DO UPDATE SET sound_id = excluded.sound_id",
);
const removeSoundStmt = db.prepare("DELETE FROM entrance_sound WHERE guild_id = ? AND user_id = ?");

const getTtsStmt = db.prepare("SELECT template FROM entrance_tts WHERE guild_id = ? AND user_id = ?");
const setTtsStmt = db.prepare(
  "INSERT INTO entrance_tts (guild_id, user_id, template) VALUES (?, ?, ?) " +
    "ON CONFLICT(guild_id, user_id) DO UPDATE SET template = excluded.template",
);
const removeTtsStmt = db.prepare("DELETE FROM entrance_tts WHERE guild_id = ? AND user_id = ?");

const getLeaveStmt = db.prepare("SELECT template FROM leave_tts WHERE guild_id = ? AND user_id = ?");
const setLeaveStmt = db.prepare(
  "INSERT INTO leave_tts (guild_id, user_id, template) VALUES (?, ?, ?) " +
    "ON CONFLICT(guild_id, user_id) DO UPDATE SET template = excluded.template",
);
const removeLeaveStmt = db.prepare("DELETE FROM leave_tts WHERE guild_id = ? AND user_id = ?");

/**
 * The user's entrance sound, if they have one.
 * @returns {import("./sounds").Sound|null}
 */
function getEntranceSound(guildId, userId) {
  const row = getSoundStmt.get(guildId, userId);
  return (row && getSound(guildId, row.sound_id)) || null;
}

/** Set a soundboard sound as entrance (replaces any TTS greeting) */
const setEntranceSound = db.transaction((guildId, userId, soundId) => {
  removeTtsStmt.run(guildId, userId);
  setSoundStmt.run(guildId, userId, soundId);
});

/** TTS greeting template for a user, or null */
function getEntranceTts(guildId, userId) {
  return getTtsStmt.get(guildId, userId)?.template || null;
}

/** Set a TTS greeting (replaces any entrance sound) */
const setEntranceTts = db.transaction((guildId, userId, template) => {
  removeSoundStmt.run(guildId, userId);
  setTtsStmt.run(guildId, userId, template);
});

/** Remove whatever entrance (sound or TTS) the user has */
const clearEntrance = db.transaction((guildId, userId) => {
  removeSoundStmt.run(guildId, userId);
  removeTtsStmt.run(guildId, userId);
});

function getLeaveTts(guildId, userId) {
  return getLeaveStmt.get(guildId, userId)?.template || null;
}

function setLeaveTts(guildId, userId, template) {
  setLeaveStmt.run(guildId, userId, template);
}

function removeLeaveTts(guildId, userId) {
  removeLeaveStmt.run(guildId, userId);
}

module.exports = {
  getEntranceSound,
  setEntranceSound,
  getEntranceTts,
  setEntranceTts,
  clearEntrance,
  getLeaveTts,
  setLeaveTts,
  removeLeaveTts,
};
