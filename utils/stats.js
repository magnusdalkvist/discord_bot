const db = require("./db");
const { getTimezone } = require("./guildSettings");
const { localParts, startOfDay, yearRange, zonedTime, WEEKDAYS } = require("./time");

// Reads the activity log (see activity.js) for /stats, /wrapped and the API.
// Everything is per server and for a time range [from, to). Results hold user
// ids, not names: the caller decides how to show people.

// Soundboard plays somebody chose (not entrances or scheduled ones)
const MANUAL = "kind = 'sound'";

const q = {
  since: db.prepare(
    "SELECT MIN(t) AS t FROM (SELECT MIN(created_at) AS t FROM plays WHERE guild_id = ? " +
      "UNION ALL SELECT MIN(joined_at) FROM voice_sessions WHERE guild_id = ?)",
  ),
  kindCounts: db.prepare(
    "SELECT kind, COUNT(*) AS n FROM plays WHERE guild_id = @g AND created_at >= @from AND created_at < @to " +
      "AND (@u IS NULL OR user_id = @u) GROUP BY kind",
  ),
  topSounds: db.prepare(
    "SELECT sound_id AS id, MAX(sound_name) AS name, COUNT(*) AS n FROM plays " +
      `WHERE guild_id = @g AND ${MANUAL} AND created_at >= @from AND created_at < @to AND (@u IS NULL OR user_id = @u) ` +
      "GROUP BY sound_id ORDER BY n DESC, name LIMIT @limit",
  ),
  topUsers: db.prepare(
    "SELECT user_id AS userId, COUNT(*) AS n FROM plays " +
      "WHERE guild_id = @g AND kind = @kind AND user_id IS NOT NULL AND created_at >= @from AND created_at < @to " +
      "GROUP BY user_id ORDER BY n DESC LIMIT @limit",
  ),
  // Messages per voice; a message that switches voices counts for each of them
  topVoices: db.prepare(
    "SELECT NULLIF(voice_id, '') AS voiceId, COUNT(*) AS n FROM play_voices " +
      "WHERE guild_id = @g AND created_at >= @from AND created_at < @to AND (@u IS NULL OR user_id = @u) " +
      "GROUP BY voice_id ORDER BY n DESC LIMIT @limit",
  ),
  // Time in voice, cut to the range; sessions still going count until now
  voiceByUser: db.prepare(
    "SELECT user_id AS userId, SUM(MIN(COALESCE(left_at, @now), @to) - MAX(joined_at, @from)) AS ms " +
      "FROM voice_sessions WHERE guild_id = @g AND joined_at < @to AND COALESCE(left_at, @now) > @from " +
      "GROUP BY user_id ORDER BY ms DESC",
  ),
  sessions: db.prepare(
    "SELECT user_id AS userId, channel_id AS channelId, MAX(joined_at, @from) AS start, " +
      "MIN(COALESCE(left_at, @now), @to) AS end FROM voice_sessions " +
      "WHERE guild_id = @g AND joined_at < @to AND COALESCE(left_at, @now) > @from AND (@u IS NULL OR user_id = @u)",
  ),
  // Replays of someone's TTS messages by other people
  replaysOf: db.prepare(
    "SELECT COUNT(*) AS n FROM plays r JOIN plays s ON r.source_id = s.id " +
      "WHERE r.guild_id = @g AND r.kind = 'replay' AND s.user_id = @u AND r.user_id != @u " +
      "AND r.created_at >= @from AND r.created_at < @to",
  ),
  // Plays by other people of the sounds someone uploaded
  uploadsPlayed: db.prepare(
    "SELECT COUNT(*) AS n FROM plays p JOIN sounds s ON p.sound_id = s.id " +
      `WHERE p.guild_id = @g AND p.${MANUAL} AND s.uploaded_by = @u AND p.user_id != @u ` +
      "AND p.created_at >= @from AND p.created_at < @to",
  ),
  playsPerSound: db.prepare(
    `SELECT sound_id AS id, COUNT(*) AS n FROM plays WHERE guild_id = ? AND ${MANUAL} GROUP BY sound_id`,
  ),
  // Sounds nobody played since tracking started, in any way
  unplayed: db.prepare(
    "SELECT id, name FROM sounds s WHERE guild_id = ? AND NOT EXISTS " +
      "(SELECT 1 FROM plays p WHERE p.guild_id = s.guild_id AND p.sound_id = s.id) ORDER BY name COLLATE NOCASE",
  ),
  movieNights: db.prepare(
    "SELECT title, imdb_id AS imdbId, suggested_by AS suggestedBy, start_time AS startTime, " +
      "rating_score AS score, rating_votes AS votes FROM movie_nights " +
      "WHERE guild_id = @g AND status != 'scheduled' AND start_time >= @from AND start_time < @to ORDER BY start_time",
  ),
};

/** When tracking started on a server (null if nothing is logged yet) */
function trackingSince(guildId) {
  return q.since.get(guildId, guildId)?.t ?? null;
}

// Wrapped is only made for years that were tracked (almost) from the start:
// tracking has to begin before this month (1-12) of the year. It comes out in
// RELEASE_MONTH, like the streaming services' versions.
const COVERED_BEFORE_MONTH = 2;
const RELEASE_MONTH = 12;
const trackedGuilds = db.prepare("SELECT guild_id FROM plays UNION SELECT guild_id FROM voice_sessions");

/**
 * The years a server can see a Wrapped for, oldest first. Empty until the first
 * fully tracked year comes out.
 * @returns {number[]}
 */
function wrappedYears(guildId, now = Date.now()) {
  const since = trackingSince(guildId);
  if (since == null) return [];
  const tz = getTimezone(guildId);
  let first = localParts(since, tz).year;
  if (since >= zonedTime(tz, first, COVERED_BEFORE_MONTH, 1)) first++;
  const today = localParts(now, tz);
  const last = today.month >= RELEASE_MONTH ? today.year : today.year - 1;
  const years = [];
  for (let y = first; y <= last; y++) years.push(y);
  return years;
}

/** The newest Wrapped year out on any server, or null */
function latestWrappedYear(now = Date.now()) {
  let latest = null;
  for (const { guild_id: guildId } of trackedGuilds.all()) {
    const year = wrappedYears(guildId, now).at(-1);
    if (year && (latest == null || year > latest)) latest = year;
  }
  return latest;
}

/** The month (1-12) and year the first Wrapped of a server comes out, or null */
function firstWrappedRelease(guildId) {
  const since = trackingSince(guildId);
  const tz = getTimezone(guildId);
  const start = since ?? Date.now();
  let first = localParts(start, tz).year;
  if (start >= zonedTime(tz, first, COVERED_BEFORE_MONTH, 1)) first++;
  return { year: first, month: RELEASE_MONTH };
}

const PERIODS = {
  today: "today",
  week: "the last 7 days",
  month: "the last 30 days",
  year: "this year",
  all: "all time",
};

/** @returns {{from: number, to: number, label: string}} */
function periodRange(guildId, period = "all", now = Date.now()) {
  const tz = getTimezone(guildId);
  const day = 24 * 60 * 60 * 1000;
  const from = {
    today: () => startOfDay(now, tz),
    week: () => now - 7 * day,
    month: () => now - 30 * day,
    year: () => yearRange(localParts(now, tz).year, tz)[0],
    all: () => 0,
  }[period]();
  return { from, to: now + 1, label: PERIODS[period] };
}

const params = (guildId, from, to, extra = {}) => ({ g: guildId, from, to, now: Date.now(), u: null, ...extra });

function kindCounts(guildId, from, to, userId = null) {
  const counts = { sound: 0, tts: 0, replay: 0, entrance: 0, leave: 0, scheduled: 0 };
  for (const r of q.kindCounts.all(params(guildId, from, to, { u: userId }))) counts[r.kind] = r.n;
  return counts;
}

// 1-based place of a user in a ranking, or null
const rankOf = (rows, userId) => {
  const i = rows.findIndex((r) => r.userId === userId);
  return i === -1 ? null : i + 1;
};

// Breaks shorter than this (someone rejoining, everyone hopping channels) don't
// end a voice session
const SESSION_GAP_MS = 5 * 60 * 1000;

/**
 * How long voice was in use on the server: the time anyone at all was in a
 * voice channel, so 3 people for an hour is 1 hour, not 3. A session runs from
 * the first person joining to the last one leaving.
 * @returns {{activeMs: number, sessions: number, longest: {start: number, ms: number}|null,
 *   busiestDay: {date: string, ms: number}|null}}
 */
function voiceActivity(guildId, from, to) {
  const tz = getTimezone(guildId);
  const intervals = q.sessions
    .all(params(guildId, from, to))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);
  let activeMs = 0;
  const blocks = [];
  let covered = null; // the stretch of time being merged right now
  const byDate = new Map();
  const addCovered = (start, end) => {
    activeMs += end - start;
    const date = localParts(start, tz).date;
    byDate.set(date, (byDate.get(date) ?? 0) + end - start);
  };
  for (const { start, end } of intervals) {
    if (covered && start <= covered.end) {
      covered.end = Math.max(covered.end, end);
    } else {
      if (covered) addCovered(covered.start, covered.end);
      covered = { start, end };
    }
    const block = blocks.at(-1);
    if (block && start - block.end < SESSION_GAP_MS) block.end = Math.max(block.end, end);
    else blocks.push({ start, end });
  }
  if (covered) addCovered(covered.start, covered.end);
  const longest = blocks.reduce((best, b) => (!best || b.end - b.start > best.ms ? { start: b.start, ms: b.end - b.start } : best), null);
  const busiest = [...byDate.entries()].sort((a, b) => b[1] - a[1])[0];
  return { activeMs, sessions: blocks.length, longest, busiestDay: busiest ? { date: busiest[0], ms: busiest[1] } : null };
}

/**
 * The numbers for /stats server.
 * voiceMs adds up everyone's time; voiceActivity is how long voice was in use.
 * @returns {{counts, voiceMs: number, topSounds, topPlayers, topTts, topVoiceTime, topVoices}}
 */
function serverStats(guildId, from, to, limit = 10) {
  const p = params(guildId, from, to, { limit });
  const voice = q.voiceByUser.all(p);
  return {
    counts: kindCounts(guildId, from, to),
    voiceMs: voice.reduce((sum, r) => sum + r.ms, 0),
    voiceActivity: voiceActivity(guildId, from, to),
    topSounds: q.topSounds.all(p),
    topPlayers: q.topUsers.all({ ...p, kind: "sound" }),
    topTts: q.topUsers.all({ ...p, kind: "tts" }),
    topVoiceTime: voice.slice(0, limit),
    topVoices: q.topVoices.all(p),
  };
}

/** The numbers for /stats user */
function userStats(guildId, userId, from, to, limit = 5) {
  const p = params(guildId, from, to, { limit, u: userId });
  const all = params(guildId, from, to, { limit: 1_000_000 });
  const voice = q.voiceByUser.all(all);
  return {
    counts: kindCounts(guildId, from, to, userId),
    voiceMs: voice.find((r) => r.userId === userId)?.ms ?? 0,
    voiceRank: rankOf(voice, userId),
    soundRank: rankOf(q.topUsers.all({ ...all, kind: "sound" }), userId),
    ttsRank: rankOf(q.topUsers.all({ ...all, kind: "tts" }), userId),
    topSounds: q.topSounds.all(p),
    topVoices: q.topVoices.all(p),
    replayedByOthers: q.replaysOf.get(p).n,
    uploadsPlayedByOthers: q.uploadsPlayed.get(p).n,
  };
}

/** How often each sound was picked on the soundboard (since tracking started) @returns {Map<number, number>} */
function playsPerSound(guildId) {
  return new Map(q.playsPerSound.all(guildId).map((r) => [r.id, r.n]));
}

/** Sounds that were never played since tracking started */
const unplayedSounds = (guildId) => q.unplayed.all(guildId);

// Voice sessions summed up: per channel, per weekday, per join hour and per day
function sessionPatterns(sessions, tz) {
  const byChannel = new Map();
  const byWeekday = new Map();
  const byHour = new Map();
  const byDate = new Map();
  let longest = null;
  for (const s of sessions) {
    const ms = s.end - s.start;
    if (ms <= 0) continue;
    const start = localParts(s.start, tz);
    byChannel.set(s.channelId, (byChannel.get(s.channelId) ?? 0) + ms);
    byWeekday.set(start.weekday, (byWeekday.get(start.weekday) ?? 0) + ms);
    byHour.set(start.hour, (byHour.get(start.hour) ?? 0) + 1);
    byDate.set(start.date, (byDate.get(start.date) ?? 0) + ms);
    if (!longest || ms > longest.ms) longest = { ms, start: s.start, channelId: s.channelId };
  }
  const top = (map) => [...map.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
  return {
    longest,
    topChannel: top(byChannel) && { channelId: top(byChannel)[0], ms: top(byChannel)[1] },
    topWeekday: top(byWeekday) && { weekday: top(byWeekday)[0], ms: top(byWeekday)[1] },
    usualHour: top(byHour)?.[0] ?? null,
    busiestDay: top(byDate) && { date: top(byDate)[0], ms: top(byDate)[1] },
  };
}

function movieSummary(guildId, from, to, userId = null) {
  const nights = q.movieNights.all(params(guildId, from, to));
  const rated = nights.filter((n) => n.votes > 0).sort((a, b) => b.score - a.score);
  const bySuggester = new Map();
  for (const n of nights) {
    if (n.suggestedBy) bySuggester.set(n.suggestedBy, (bySuggester.get(n.suggestedBy) ?? 0) + 1);
  }
  const mine = userId ? nights.filter((n) => n.suggestedBy === userId) : [];
  const mineRated = mine.filter((n) => n.votes > 0).sort((a, b) => b.score - a.score);
  return {
    count: nights.length,
    nights,
    best: rated[0] ?? null,
    worst: rated.length > 1 ? rated[rated.length - 1] : null,
    topSuggesters: [...bySuggester.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([userId, n]) => ({ userId, n })),
    yours: mine.length,
    yourBest: mineRated[0] ?? null,
  };
}

/** A server's year: totals, leaderboards, busiest day, movie nights */
function serverWrapped(guildId, year) {
  const tz = getTimezone(guildId);
  const [from, to] = yearRange(year, tz);
  const stats = serverStats(guildId, from, to, 5);
  const patterns = sessionPatterns(q.sessions.all(params(guildId, from, to)), tz);
  const people = new Set(q.voiceByUser.all(params(guildId, from, to)).map((r) => r.userId));
  return {
    year,
    timezone: tz,
    from,
    to,
    trackingSince: trackingSince(guildId),
    ...stats,
    people: people.size,
    // The day voice was in use longest
    busiestDay: stats.voiceActivity.busiestDay,
    topChannel: patterns.topChannel,
    movies: movieSummary(guildId, from, to),
  };
}

/** One person's year on a server */
function userWrapped(guildId, userId, year) {
  const tz = getTimezone(guildId);
  const [from, to] = yearRange(year, tz);
  const stats = userStats(guildId, userId, from, to, 5);
  const patterns = sessionPatterns(q.sessions.all(params(guildId, from, to, { u: userId })), tz);
  return {
    year,
    timezone: tz,
    from,
    to,
    trackingSince: trackingSince(guildId),
    userId,
    ...stats,
    ...patterns,
    movies: movieSummary(guildId, from, to, userId),
  };
}

const WEEKDAY_NAMES = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

module.exports = {
  PERIODS,
  WEEKDAYS,
  WEEKDAY_NAMES,
  trackingSince,
  wrappedYears,
  latestWrappedYear,
  firstWrappedRelease,
  periodRange,
  serverStats,
  userStats,
  voiceActivity,
  playsPerSound,
  unplayedSounds,
  serverWrapped,
  userWrapped,
};
