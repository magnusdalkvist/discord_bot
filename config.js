require("dotenv/config");
const path = require("node:path");

// Everything here is per installation (secrets and limits). Settings that differ
// per Discord server live in the database and are changed with /settings.

const list = (value) =>
  (value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const number = (value, fallback) => (value === undefined || value === "" ? fallback : Number(value));

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));

module.exports = {
  token: process.env.TOKEN,
  clientId: process.env.CLIENT_ID,
  // Extra users (besides the application's owner/team) who may use /settings everywhere
  botOwnerIds: list(process.env.BOT_OWNER_IDS),
  // Register slash commands in this one server only (instant, for development)
  devGuildId: process.env.DEV_GUILD_ID || undefined,

  dataDir,
  dbPath: process.env.DB_PATH || path.join(dataDir, "bot.db"),

  // Soundboard uploads
  soundMaxSeconds: number(process.env.SOUND_MAX_SECONDS, 60),
  soundMaxMb: number(process.env.SOUND_MAX_MB, 10),
  soundLimitPerGuild: number(process.env.SOUND_LIMIT_PER_GUILD, 500),

  // Time zone for scheduled sounds, "today" in /stats and the year of /wrapped,
  // until a server sets its own with /settings timezone
  defaultTimezone: process.env.TIMEZONE || "UTC",

  // Sound effects from freesound.org (optional): [sfx dog bark] in TTS and /sfx
  freesoundApiKey: process.env.FREESOUND_API_KEY || undefined,
  // Longest Freesound sound to use (long ones can be cut with [stop] in a layer)
  freesoundMaxSeconds: number(process.env.FREESOUND_MAX_SECONDS, 120),

  // Movie night (optional)
  tmdbApiKey: process.env.TMDB_API_KEY,

  // Text-to-speech with Fish Audio (optional)
  fishApiKey: process.env.FISH_API_KEY,
  fishModel: process.env.FISH_MODEL || "s2.1-pro-free",
  // Voice for users who haven't picked one; empty = Fish's default voice
  fishVoiceId: process.env.FISH_VOICE_ID || undefined,
  // Extra TTS gain in dB pushed into a compressor + limiter (0 = just normalized
  // to -16 LUFS; 16 ≈ -10 LUFS, about soundboard level; higher = louder but more squashed)
  ttsBoostDb: number(process.env.TTS_BOOST_DB, 16),
};
