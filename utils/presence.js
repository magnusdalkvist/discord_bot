const { ActivityType } = require("discord.js");
const db = require("./db");
const movieStore = require("./movieNightStore");
const { latestWrappedYear } = require("./stats");

// The bot's status under its name. A bot can't show a Rich Presence card, only
// one line, the same on every server:
//   "Watching Shrek 2"        during a movie night
//   rotating stats            otherwise ("🔊 123 sounds played today", ...)
// Discord limits how often a bot may change it, so changes are spaced out.
//
// What plays right now isn't shown there (sounds are too short for that), but
// it's kept for the website's "now playing".

const MIN_GAP_MS = 15_000;
const ROTATE_MS = 60_000;
// How long something counts as playing when the clip's length isn't known
const DEFAULT_PLAY_SECONDS = 10;
const MIN_PLAY_SECONDS = 5;
// Movie nights that were never ended in Discord stop counting after this
const MAX_MOVIE_MS = 6 * 60 * 60 * 1000;

let client = null;
let lastApplied = 0;
let appliedKey = null;
let pendingTimer = null;
let rotation = 0;
// guildId -> { kind, label, userId, at, until }: what plays on each server
const nowPlaying = new Map();

const playsSince = db.prepare("SELECT COUNT(*) AS n FROM plays WHERE created_at >= ? AND kind IN ('sound', 'tts', 'replay', 'scheduled')");
const inVoiceNow = db.prepare("SELECT COUNT(DISTINCT user_id) AS n FROM voice_sessions WHERE left_at IS NULL");

const custom = (state) => ({ type: ActivityType.Custom, name: "Custom Status", state });

// Idle lines; ones that return null are skipped
const IDLE = [
  () => {
    const n = playsSince.get(Date.now() - 24 * 60 * 60 * 1000).n;
    return n > 0 ? custom(`🔊 ${n.toLocaleString("en-US")} sounds played today`) : null;
  },
  () => {
    const n = inVoiceNow.get().n;
    return n > 0 ? { type: ActivityType.Watching, name: `${n} ${n === 1 ? "person" : "people"} in voice` } : null;
  },
  // Only in December, once this year's Wrapped is out
  () => {
    const year = new Date().getFullYear();
    return new Date().getMonth() === 11 && latestWrappedYear() === year ? custom(`🎁 /wrapped ${year} is out`) : null;
  },
  () => {
    const n = movieStore.watchedCount();
    return n > 0 ? custom(`🎬 ${n} movie nights so far`) : null;
  },
  () => custom("🎛️ /soundboard show"),
];

function desired() {
  const now = Date.now();
  const night = movieStore.activeNight();
  if (night && now - (night.startTime ?? now) < MAX_MOVIE_MS) {
    return { type: ActivityType.Watching, name: night.title.slice(0, 128) };
  }
  for (let i = 0; i < IDLE.length; i++) {
    const activity = IDLE[(rotation + i) % IDLE.length]();
    if (activity) return activity;
  }
  return custom("🎛️ /soundboard show");
}

// Apply the status now, or as soon as the rate limit allows
function update() {
  if (!client?.user) return;
  const wait = lastApplied + MIN_GAP_MS - Date.now();
  if (wait > 0) {
    if (!pendingTimer) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        update();
      }, wait);
      pendingTimer.unref();
    }
    return;
  }
  let activity;
  try {
    activity = desired();
  } catch (error) {
    console.error("Error working out the bot's status:", error);
    return;
  }
  const key = JSON.stringify(activity);
  if (key === appliedKey) return;
  appliedKey = key;
  lastApplied = Date.now();
  client.user.setPresence({ activities: [activity], status: "online" });
}

/**
 * Remember what plays on a server, for the website's "now playing".
 * @param {{guildId: string, kind: string, label: string, userId?: string, seconds?: number|null}} play
 */
function playing({ guildId, kind, label, userId, seconds }) {
  const now = Date.now();
  const length = Math.max(MIN_PLAY_SECONDS, seconds || DEFAULT_PLAY_SECONDS);
  nowPlaying.set(guildId, { guildId, kind, label, userId: userId ?? null, at: now, until: now + length * 1000 });
}

/** What's playing on a server right now, or null */
function getNowPlaying(guildId) {
  const play = nowPlaying.get(guildId);
  return play && play.until > Date.now() ? play : null;
}

/** Start keeping the status up to date (once the client is ready) */
function startPresence(readyClient) {
  client = readyClient;
  update();
  setInterval(() => {
    rotation++;
    update();
  }, ROTATE_MS).unref();
}

module.exports = { startPresence, playing, getNowPlaying, update };
