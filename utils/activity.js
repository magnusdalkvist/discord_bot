const db = require("./db");
const presence = require("./presence");

// Writes the activity log behind /stats, /wrapped and the website's "now playing":
// - plays: everything the bot played, and who made it play
// - play_voices: every voice a TTS message used
// - voice_sessions: who was in which voice channel, from when to when
// Only people (no bots) are tracked. Reading happens in stats.js.

const HEARTBEAT_KEY = "activity_heartbeat";
const HEARTBEAT_MS = 60_000;

const stmts = {
  insertPlay: db.prepare(
    "INSERT INTO plays (guild_id, user_id, kind, sound_id, sound_name, voice_id, text, audio_file, source_id, created_at) " +
      "VALUES (@guildId, @userId, @kind, @soundId, @soundName, @voiceId, @text, @audioFile, @sourceId, @createdAt)",
  ),
  getPlay: db.prepare("SELECT * FROM plays WHERE id = ?"),
  insertVoice: db.prepare(
    "INSERT OR IGNORE INTO play_voices (play_id, guild_id, user_id, voice_id, created_at) VALUES (?, ?, ?, ?, ?)",
  ),

  openSession: db.prepare("SELECT * FROM voice_sessions WHERE guild_id = ? AND user_id = ? AND left_at IS NULL"),
  startSession: db.prepare(
    "INSERT INTO voice_sessions (guild_id, user_id, channel_id, joined_at) VALUES (?, ?, ?, ?)",
  ),
  endSession: db.prepare(
    "UPDATE voice_sessions SET left_at = MAX(joined_at, ?) WHERE guild_id = ? AND user_id = ? AND left_at IS NULL",
  ),
  allOpen: db.prepare("SELECT * FROM voice_sessions WHERE left_at IS NULL"),
  endById: db.prepare("UPDATE voice_sessions SET left_at = MAX(joined_at, ?) WHERE id = ?"),
};

/**
 * @typedef {"sound"|"tts"|"replay"|"entrance"|"leave"|"scheduled"} PlayKind
 * @typedef {{id: number, guildId: string, userId: string|null, kind: PlayKind, soundId: number|null,
 *   soundName: string|null, voiceId: string|null, text: string|null, audioFile: string|null,
 *   sourceId: number|null, createdAt: number}} Play
 */

/**
 * Log something the bot played.
 * @param {{guildId: string, userId?: string, kind: PlayKind, sound?: {id: number, name: string},
 *   voiceId?: string, text?: string, audioFile?: string, sourceId?: number, voices?: string[]}} play
 *   voices: every voice the message spoke in (see voicesUsed in ttsScript.js), for voice stats
 * @returns {number} the play's id
 */
const logPlay = db.transaction(({ guildId, userId, kind, sound, voiceId, text, audioFile, sourceId, voices = [] }) => {
  const createdAt = Date.now();
  const result = stmts.insertPlay.run({
    guildId,
    userId: userId ?? null,
    kind,
    soundId: sound?.id ?? null,
    soundName: sound?.name ?? null,
    voiceId: voiceId ?? null,
    text: text ?? null,
    audioFile: audioFile ?? null,
    sourceId: sourceId ?? null,
    createdAt,
  });
  const id = Number(result.lastInsertRowid);
  for (const voice of voices) stmts.insertVoice.run(id, guildId, userId ?? null, voice || "", createdAt);
  return id;
});

/**
 * TTS messages logged before play_voices existed: work out their voices from
 * the stored text, once.
 */
function backfillPlayVoices() {
  const KEY = "play_voices_backfilled";
  if (db.getKv(KEY)) return;
  // Loaded here: the TTS parser pulls in voices and sounds
  const { parseVoiceTags, voicesUsed } = require("./ttsScript");
  const rows = db
    .prepare("SELECT * FROM plays p WHERE kind = 'tts' AND text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM play_voices v WHERE v.play_id = p.id)")
    .all();
  db.transaction(() => {
    for (const r of rows) {
      const parsed = parseVoiceTags(r.text, r.voice_id ?? undefined, { guildId: r.guild_id });
      const voices = parsed.error ? [r.voice_id || ""] : voicesUsed(parsed.parts);
      for (const voice of voices) stmts.insertVoice.run(r.id, r.guild_id, r.user_id, voice || "", r.created_at);
    }
    db.setKv(KEY, "1");
  })();
  if (rows.length) console.log(`Worked out the voices of ${rows.length} earlier TTS messages`);
}

/**
 * Log a play, and remember it as what's playing now (for the website).
 * Logging must never stop the sound, so errors are only reported.
 * @param {Parameters<typeof logPlay>[0]} play
 * @param {{label: string, seconds?: number|null}} shown
 * @returns {number|null} the play's id
 */
function recordPlay(play, { label, seconds } = {}) {
  let id = null;
  try {
    id = logPlay(play);
  } catch (error) {
    console.error("Error logging a play:", error);
  }
  if (label) presence.playing({ guildId: play.guildId, kind: play.kind, label, userId: play.userId, seconds });
  return id;
}

/** @returns {Play|undefined} */
function getPlay(id) {
  const r = stmts.getPlay.get(Number(id));
  return (
    r && {
      id: r.id,
      guildId: r.guild_id,
      userId: r.user_id,
      kind: r.kind,
      soundId: r.sound_id,
      soundName: r.sound_name,
      voiceId: r.voice_id,
      text: r.text,
      audioFile: r.audio_file,
      sourceId: r.source_id,
      createdAt: r.created_at,
    }
  );
}

// The AFK channel doesn't count as hanging out
const counts = (channel) => Boolean(channel) && channel.id !== channel.guild.afkChannelId;

/**
 * Follow a member from one channel to another (either can be null). Call it
 * for every voice state change of a person.
 */
const voiceMoved = db.transaction((guildId, userId, oldChannel, newChannel, at = Date.now()) => {
  if (oldChannel?.id === newChannel?.id) return;
  stmts.endSession.run(at, guildId, userId);
  if (counts(newChannel)) stmts.startSession.run(guildId, userId, newChannel.id, at);
});

/**
 * After a (re)start: sessions of people who are still in the same channel go
 * on; the others end when the bot was last seen running. People who joined
 * while the bot was off start now.
 */
const reconcileSessions = db.transaction((client) => {
  const now = Date.now();
  const lastAlive = Math.min(now, Number(db.getKv(HEARTBEAT_KEY)) || now);
  const open = new Set();
  for (const session of stmts.allOpen.all()) {
    const state = client.guilds.cache.get(session.guild_id)?.voiceStates.cache.get(session.user_id);
    if (state?.channelId === session.channel_id) open.add(`${session.guild_id}:${session.user_id}`);
    else stmts.endById.run(lastAlive, session.id);
  }
  for (const guild of client.guilds.cache.values()) {
    for (const state of guild.voiceStates.cache.values()) {
      if (!counts(state.channel) || state.member?.user.bot) continue;
      if (!open.has(`${guild.id}:${state.id}`)) stmts.startSession.run(guild.id, state.id, state.channelId, now);
    }
  }
});

/** Remember that the bot is running, so a crash doesn't leave sessions open forever */
function startHeartbeat() {
  touchHeartbeat();
  const timer = setInterval(touchHeartbeat, HEARTBEAT_MS);
  timer.unref();
  return timer;
}

/**
 * On shutdown. Sessions stay open: whoever is still in the same channel when the
 * bot is back just goes on, the others end now.
 */
const touchHeartbeat = () => db.setKv(HEARTBEAT_KEY, String(Date.now()));

module.exports = { logPlay, recordPlay, getPlay, backfillPlayVoices, voiceMoved, reconcileSessions, startHeartbeat, touchHeartbeat };
