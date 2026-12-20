const db = require("./db");

// Movie night data per server: the suggestion list, the open vote, and one row
// per scheduled event (scheduled -> started -> ended) with its rating.

const stmts = {
  unwatched: db.prepare(
    "SELECT * FROM movies WHERE guild_id = ? AND watched = 0 ORDER BY created_at, id",
  ),
  findUnwatched: db.prepare("SELECT * FROM movies WHERE guild_id = ? AND imdb_id = ? AND watched = 0"),
  addMovie: db.prepare(
    "INSERT INTO movies (guild_id, imdb_id, title, watched, suggested_by, created_at) VALUES (?, ?, ?, 0, ?, ?)",
  ),
  lastSuggestion: db.prepare(
    "SELECT * FROM movies WHERE guild_id = ? AND suggested_by = ? AND watched = 0 ORDER BY created_at DESC, id DESC LIMIT 1",
  ),
  deleteMovie: db.prepare("DELETE FROM movies WHERE id = ?"),
  markWatched: db.prepare("UPDATE movies SET watched = 1 WHERE guild_id = ? AND imdb_id = ?"),

  getPoll: db.prepare("SELECT * FROM movie_polls WHERE guild_id = ?"),
  setPoll: db.prepare(
    "INSERT INTO movie_polls (guild_id, channel_id, message_id, created_by) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(guild_id) DO UPDATE SET channel_id = excluded.channel_id, message_id = excluded.message_id, created_by = excluded.created_by",
  ),
  clearPoll: db.prepare("DELETE FROM movie_polls WHERE guild_id = ?"),

  getNight: db.prepare("SELECT * FROM movie_nights WHERE event_id = ?"),
  addNight: db.prepare(
    "INSERT INTO movie_nights (event_id, guild_id, channel_id, imdb_id, title, suggested_by, status) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'scheduled')",
  ),
  startNight: db.prepare(
    "UPDATE movie_nights SET status = 'started', start_time = COALESCE(start_time, ?) WHERE event_id = ?",
  ),
  endNight: db.prepare(
    "UPDATE movie_nights SET status = 'ended', start_time = COALESCE(start_time, ?) WHERE event_id = ?",
  ),
  deleteNight: db.prepare("DELETE FROM movie_nights WHERE event_id = ?"),
  history: db.prepare(
    "SELECT * FROM movie_nights WHERE guild_id = ? AND status != 'scheduled' ORDER BY start_time DESC LIMIT ?",
  ),
  latestUnrated: db.prepare(
    "SELECT * FROM movie_nights WHERE guild_id = ? AND status != 'scheduled' AND rating_votes IS NULL " +
      "ORDER BY start_time DESC LIMIT 1",
  ),
  setRatingPoll: db.prepare(
    "UPDATE movie_nights SET rating_poll_channel_id = ?, rating_poll_message_id = ?, rating_poll_ends_at = ? WHERE event_id = ?",
  ),
  setRating: db.prepare(
    "UPDATE movie_nights SET rating_score = ?, rating_votes = ?, rating_poll_ends_at = NULL WHERE event_id = ?",
  ),
  // The movie night going on right now, on any server (for the bot's status)
  active: db.prepare("SELECT * FROM movie_nights WHERE status = 'started' ORDER BY start_time DESC LIMIT 1"),
  watchedCount: db.prepare("SELECT COUNT(*) AS n FROM movie_nights WHERE status != 'scheduled'"),
  topRated: db.prepare(
    "SELECT * FROM movie_nights WHERE guild_id = ? AND rating_votes > 0 ORDER BY rating_score DESC, rating_votes DESC LIMIT ?",
  ),
  suggesterAverages: db.prepare(
    "SELECT suggested_by, AVG(rating_score) AS avg, COUNT(*) AS n FROM movie_nights " +
      "WHERE guild_id = ? AND rating_votes > 0 AND suggested_by IS NOT NULL GROUP BY suggested_by ORDER BY avg DESC",
  ),
  openRatingPolls: db.prepare(
    "SELECT * FROM movie_nights WHERE rating_poll_ends_at IS NOT NULL AND rating_votes IS NULL",
  ),
};

/**
 * @typedef {{id: number, guildId: string, imdbId: string, title: string, watched: boolean, suggestedBy: string|null}} Movie
 * @typedef {{eventId: string, guildId: string, channelId: string|null, imdbId: string, title: string,
 *   suggestedBy: string|null, status: "scheduled"|"started"|"ended", startTime: number|null,
 *   ratingPollChannelId: string|null, ratingPollMessageId: string|null, ratingPollEndsAt: number|null,
 *   ratingScore: number|null, ratingVotes: number|null}} Night
 */

/** @returns {Movie} */
const toMovie = (r) =>
  r && {
    id: r.id,
    guildId: r.guild_id,
    imdbId: r.imdb_id,
    title: r.title,
    watched: r.watched === 1,
    suggestedBy: r.suggested_by,
  };

/** @returns {Night} */
const toNight = (r) =>
  r && {
    eventId: r.event_id,
    guildId: r.guild_id,
    channelId: r.channel_id,
    imdbId: r.imdb_id,
    title: r.title,
    suggestedBy: r.suggested_by,
    status: r.status,
    startTime: r.start_time,
    ratingPollChannelId: r.rating_poll_channel_id,
    ratingPollMessageId: r.rating_poll_message_id,
    ratingPollEndsAt: r.rating_poll_ends_at,
    ratingScore: r.rating_score,
    ratingVotes: r.rating_votes,
  };

module.exports = {
  /** @returns {Movie[]} */
  unwatchedMovies: (guildId) => stmts.unwatched.all(guildId).map(toMovie),
  /** @returns {Movie|undefined} */
  findUnwatched: (guildId, imdbId) => toMovie(stmts.findUnwatched.get(guildId, imdbId)),
  addMovie: (guildId, imdbId, title, suggestedBy) =>
    stmts.addMovie.run(guildId, imdbId, title, suggestedBy, Date.now()),
  /** @returns {Movie|undefined} */
  lastSuggestion: (guildId, userId) => toMovie(stmts.lastSuggestion.get(guildId, userId)),
  deleteMovie: (id) => stmts.deleteMovie.run(id),

  getPoll: (guildId) => {
    const r = stmts.getPoll.get(guildId);
    return r && { channelId: r.channel_id, messageId: r.message_id, createdBy: r.created_by };
  },
  setPoll: (guildId, channelId, messageId, createdBy) => stmts.setPoll.run(guildId, channelId, messageId, createdBy),
  clearPoll: (guildId) => stmts.clearPoll.run(guildId),

  /** @returns {Night|undefined} */
  getNight: (eventId) => toNight(stmts.getNight.get(eventId)),
  addNight: ({ eventId, guildId, channelId, imdbId, title, suggestedBy }) =>
    stmts.addNight.run(eventId, guildId, channelId, imdbId, title, suggestedBy ?? null),
  startNight: (eventId) => stmts.startNight.run(Date.now(), eventId),
  /** Ends the night and marks its movie as watched */
  endNight: db.transaction((night) => {
    stmts.endNight.run(Date.now(), night.eventId);
    stmts.markWatched.run(night.guildId, night.imdbId);
  }),
  deleteNight: (eventId) => stmts.deleteNight.run(eventId),
  /** @returns {Night[]} newest first */
  history: (guildId, limit = 15) => stmts.history.all(guildId, limit).map(toNight),
  /** @returns {Night|undefined} */
  latestUnrated: (guildId) => toNight(stmts.latestUnrated.get(guildId)),
  setRatingPoll: (eventId, channelId, messageId, endsAt) =>
    stmts.setRatingPoll.run(channelId, messageId, endsAt, eventId),
  setRating: db.transaction((night, score, votes) => {
    stmts.setRating.run(score, votes, night.eventId);
    stmts.markWatched.run(night.guildId, night.imdbId);
  }),
  /** @returns {Night|undefined} a movie night that's on right now, on any server */
  activeNight: () => toNight(stmts.active.get()),
  /** Movie nights that happened, on all servers */
  watchedCount: () => stmts.watchedCount.get().n,
  /** @returns {Night[]} best rated first */
  topRated: (guildId, limit = 10) => stmts.topRated.all(guildId, limit).map(toNight),
  /** @returns {{userId: string, avg: number, n: number}[]} average rating of each person's picks */
  suggesterAverages: (guildId) =>
    stmts.suggesterAverages.all(guildId).map((r) => ({ userId: r.suggested_by, avg: r.avg, n: r.n })),
  /** Rating polls that still have to be counted (e.g. after a restart) @returns {Night[]} */
  openRatingPolls: () => stmts.openRatingPolls.all().map(toNight),
};
