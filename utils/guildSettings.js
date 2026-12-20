const db = require("./db");
const { defaultTimezone } = require("../config");

// Per-server settings, changed by admins with /settings. Cached in memory;
// every write goes through here so the cache stays right.

const DEFAULTS = {
  ttsRoleId: null,
  soundboardRoleId: null,
  autoJoin: false,
  movieLocation: null,
  timezone: null,
};

const COLUMNS = {
  ttsRoleId: "tts_role_id",
  soundboardRoleId: "soundboard_role_id",
  autoJoin: "auto_join",
  movieLocation: "movie_location",
  timezone: "timezone",
};

const getStmt = db.prepare("SELECT * FROM guild_settings WHERE guild_id = ?");
const ensureStmt = db.prepare("INSERT OR IGNORE INTO guild_settings (guild_id) VALUES (?)");
const updateStmts = Object.fromEntries(
  Object.entries(COLUMNS).map(([key, column]) => [
    key,
    db.prepare(`UPDATE guild_settings SET ${column} = ? WHERE guild_id = ?`),
  ]),
);

const cache = new Map();

function getSettings(guildId) {
  if (cache.has(guildId)) return cache.get(guildId);
  const row = getStmt.get(guildId);
  const settings = row
    ? {
        ttsRoleId: row.tts_role_id,
        soundboardRoleId: row.soundboard_role_id,
        autoJoin: row.auto_join === 1,
        movieLocation: row.movie_location,
        timezone: row.timezone,
      }
    : { ...DEFAULTS };
  cache.set(guildId, settings);
  return settings;
}

/**
 * @param {string} guildId
 * @param {Partial<typeof DEFAULTS>} patch
 */
const updateSettings = db.transaction((guildId, patch) => {
  ensureStmt.run(guildId);
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in COLUMNS)) throw new Error(`Unknown setting ${key}`);
    updateStmts[key].run(typeof value === "boolean" ? Number(value) : value ?? null, guildId);
  }
  cache.delete(guildId);
});

// Feature bans: users who may not use a feature, whatever their roles
const FEATURES = ["tts", "soundboard"];
const isBannedStmt = db.prepare(
  "SELECT 1 FROM feature_bans WHERE guild_id = ? AND user_id = ? AND feature = ?",
);
const banStmt = db.prepare("INSERT OR IGNORE INTO feature_bans (guild_id, user_id, feature) VALUES (?, ?, ?)");
const unbanStmt = db.prepare("DELETE FROM feature_bans WHERE guild_id = ? AND user_id = ? AND feature = ?");
const listBansStmt = db.prepare("SELECT user_id, feature FROM feature_bans WHERE guild_id = ? ORDER BY feature");

const isBanned = (guildId, userId, feature) => Boolean(isBannedStmt.get(guildId, userId, feature));
const ban = (guildId, userId, feature) => banStmt.run(guildId, userId, feature).changes > 0;
const unban = (guildId, userId, feature) => unbanStmt.run(guildId, userId, feature).changes > 0;
const listBans = (guildId) => listBansStmt.all(guildId).map((r) => ({ userId: r.user_id, feature: r.feature }));

/** The server's time zone, or the bot's default */
const getTimezone = (guildId) => getSettings(guildId).timezone || defaultTimezone;

module.exports = { getSettings, getTimezone, updateSettings, isBanned, ban, unban, listBans, FEATURES };
