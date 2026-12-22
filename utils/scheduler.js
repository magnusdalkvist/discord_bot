const { ChannelType } = require("discord.js");
const db = require("./db");
const { getSound } = require("./sounds");
const { getTimezone } = require("./guildSettings");
const { canUse } = require("./featureRoles");
const { playSound, getVoiceConnection, VoiceError } = require("./voiceManager");
const { parseVoiceTags, MAX_SCRIPT_LENGTH } = require("./ttsScript");
const { generateSequence } = require("./tts");
const { voiceName } = require("./ttsVoices");
const { recordPlay } = require("./activity");
const { localParts, zonedTime, nextDate, WEEKDAYS } = require("./time");

// Scheduled sounds: a soundboard sound or a TTS message at a time of day, in
// the server's time zone. It plays in the voice channel the bot is in, or else
// the one with the most people; when nobody is in voice it's skipped.
// A missed time (bot offline) is skipped too, not played late.

const TICK_MS = 15_000;
const MAX_PER_GUILD = 25;

/** days value -> label and the weekdays it plays on ("once" uses once_date) */
const DAYS = {
  once: { label: "once", days: null },
  daily: { label: "every day", days: WEEKDAYS },
  weekdays: { label: "on weekdays", days: ["mon", "tue", "wed", "thu", "fri"] },
  weekends: { label: "on weekends", days: ["sat", "sun"] },
  mon: { label: "every Monday", days: ["mon"] },
  tue: { label: "every Tuesday", days: ["tue"] },
  wed: { label: "every Wednesday", days: ["wed"] },
  thu: { label: "every Thursday", days: ["thu"] },
  fri: { label: "every Friday", days: ["fri"] },
  sat: { label: "every Saturday", days: ["sat"] },
  sun: { label: "every Sunday", days: ["sun"] },
};

const stmts = {
  all: db.prepare("SELECT * FROM scheduled_sounds ORDER BY time, id"),
  forGuild: db.prepare("SELECT * FROM scheduled_sounds WHERE guild_id = ? ORDER BY time, id"),
  count: db.prepare("SELECT COUNT(*) AS n FROM scheduled_sounds WHERE guild_id = ?"),
  insert: db.prepare(
    "INSERT INTO scheduled_sounds (guild_id, created_by, sound_id, text, voice_id, time, days, once_date, created_at) " +
      "VALUES (@guildId, @createdBy, @soundId, @text, @voiceId, @time, @days, @onceDate, @createdAt)",
  ),
  remove: db.prepare("DELETE FROM scheduled_sounds WHERE id = ? AND guild_id = ?"),
  markRun: db.prepare("UPDATE scheduled_sounds SET last_run = ? WHERE id = ?"),
};

/**
 * @typedef {{id: number, guildId: string, createdBy: string|null, soundId: number|null, text: string|null,
 *   voiceId: string|null, time: string, days: string, onceDate: string|null, lastRun: string|null}} Schedule
 */
const toSchedule = (r) => ({
  id: r.id,
  guildId: r.guild_id,
  createdBy: r.created_by,
  soundId: r.sound_id,
  text: r.text,
  voiceId: r.voice_id,
  time: r.time,
  days: r.days,
  onceDate: r.once_date,
  lastRun: r.last_run,
});

/** "7:30", "07.30", "1930" -> "07:30"; null if it isn't a time */
function parseTime(input) {
  const m = String(input).trim().match(/^(\d{1,2})(?:[:.]?(\d{2}))?$/);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** @returns {Schedule[]} */
const listSchedules = (guildId) => stmts.forGuild.all(guildId).map(toSchedule);
const canAddSchedule = (guildId) => stmts.count.get(guildId).n < MAX_PER_GUILD;

/**
 * @param {{guildId: string, createdBy: string, soundId?: number, text?: string, voiceId?: string,
 *   time: string, days: string}} schedule - time "HH:MM", days a key of DAYS
 * @returns {Schedule}
 */
function addSchedule({ guildId, createdBy, soundId, text, voiceId, time, days }, now = Date.now()) {
  let onceDate = null;
  if (days === "once") {
    // Today if that time is still to come, else tomorrow
    const local = localParts(now, getTimezone(guildId));
    onceDate = time > local.time ? local.date : nextDate(local.date);
  }
  const id = stmts.insert.run({
    guildId,
    createdBy,
    soundId: soundId ?? null,
    text: text ?? null,
    voiceId: voiceId ?? null,
    time,
    days,
    onceDate,
    createdAt: now,
  }).lastInsertRowid;
  return listSchedules(guildId).find((s) => s.id === Number(id));
}

const removeSchedule = (guildId, id) => stmts.remove.run(Number(id), guildId).changes > 0;

// Whether it plays on that local date
const playsOn = (schedule, local) =>
  schedule.days === "once" ? schedule.onceDate === local.date : (DAYS[schedule.days]?.days ?? []).includes(local.weekday);

/** When it plays next (ms), or null */
function nextRun(schedule, now = Date.now()) {
  const tz = getTimezone(schedule.guildId);
  const [hour, minute] = schedule.time.split(":").map(Number);
  let local = localParts(now, tz);
  for (let i = 0; i < 8; i++) {
    const [y, m, d] = local.date.split("-").map(Number);
    const at = zonedTime(tz, y, m, d, hour, minute);
    if (at > now && playsOn(schedule, local) && schedule.lastRun !== local.date) return at;
    // Noon of the next day, to step over DST changes safely
    local = localParts(zonedTime(tz, y, m, d, 12) + 24 * 60 * 60 * 1000, tz);
  }
  return null;
}

/** "07:30 every day · 🔊 fart" */
function describe(schedule) {
  const what = schedule.soundId
    ? `🔊 ${getSound(schedule.guildId, schedule.soundId)?.name ?? "deleted sound"}`
    : `🗣️ "${schedule.text.length > 40 ? `${schedule.text.slice(0, 40)}…` : schedule.text}"`;
  return `${schedule.time} ${DAYS[schedule.days]?.label ?? schedule.days} · ${what}`;
}

// The bot's channel if people are there, else the voice channel with most people
function pickChannel(guild) {
  const humans = (channel) => channel.members.filter((m) => !m.user.bot).size;
  const current = guild.channels.cache.get(getVoiceConnection(guild.id)?.joinConfig.channelId);
  if (current && humans(current) > 0) return current;
  return (
    guild.channels.cache
      .filter((c) => c.type === ChannelType.GuildVoice && c.id !== guild.afkChannelId && humans(c) > 0)
      .sort((a, b) => humans(b) - humans(a))
      .first() ?? null
  );
}

async function fire(client, schedule) {
  const guild = client.guilds.cache.get(schedule.guildId);
  if (!guild) return;
  const channel = pickChannel(guild);
  if (!channel) return; // nobody to hear it

  // Whoever made it must still be allowed to play it
  const feature = schedule.soundId ? "soundboard" : "tts";
  const member = schedule.createdBy ? await guild.members.fetch(schedule.createdBy).catch(() => null) : null;
  if (!member || !canUse(member, feature, guild.id)) return;

  let file;
  let sound;
  if (schedule.soundId) {
    sound = getSound(guild.id, schedule.soundId);
    if (!sound) return;
    file = sound.file;
  } else {
    const parsed = parseVoiceTags(schedule.text, schedule.voiceId ?? undefined, { guildId: guild.id });
    if (parsed.error) {
      console.warn(`Scheduled TTS ${schedule.id} can't be read anymore: ${parsed.error}`);
      return;
    }
    try {
      file = await generateSequence(parsed.parts, { maxLength: MAX_SCRIPT_LENGTH + 100 });
    } catch (error) {
      console.error(`Scheduled TTS ${schedule.id} couldn't be made:`, error.message);
      return;
    }
  }

  // Picked again: people may have moved while TTS was generating
  const target = pickChannel(guild);
  if (!target) return;
  playSound(target, file, true);
  recordPlay(
    {
      guildId: guild.id,
      userId: schedule.createdBy,
      kind: "scheduled",
      sound,
      voiceId: schedule.voiceId,
      text: schedule.text,
    },
    sound ? { label: sound.name, seconds: sound.duration } : { label: voiceName(schedule.voiceId, guild.id) },
  );
}

function tick(client, now = Date.now()) {
  for (const schedule of stmts.all.all().map(toSchedule)) {
    const local = localParts(now, getTimezone(schedule.guildId));
    // A one-off whose day has passed (bot was offline) is dropped
    if (schedule.days === "once" && schedule.onceDate < local.date) {
      removeSchedule(schedule.guildId, schedule.id);
      continue;
    }
    if (schedule.time !== local.time || schedule.lastRun === local.date || !playsOn(schedule, local)) continue;

    // Marked first, so a slow TTS can't make it play twice
    if (schedule.days === "once") removeSchedule(schedule.guildId, schedule.id);
    else stmts.markRun.run(local.date, schedule.id);
    fire(client, schedule).catch((error) => {
      if (!(error instanceof VoiceError)) console.error(`Error playing scheduled sound ${schedule.id}:`, error);
    });
  }
}

/** Check the schedules every few seconds */
function startScheduler(client) {
  const timer = setInterval(() => {
    try {
      tick(client);
    } catch (error) {
      console.error("Scheduler error:", error);
    }
  }, TICK_MS);
  timer.unref();
  return timer;
}

module.exports = {
  DAYS,
  MAX_PER_GUILD,
  parseTime,
  listSchedules,
  canAddSchedule,
  addSchedule,
  removeSchedule,
  nextRun,
  describe,
  playsOn,
  tick,
  startScheduler,
};
