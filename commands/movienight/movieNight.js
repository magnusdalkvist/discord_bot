const {
  SlashCommandBuilder,
  InteractionContextType,
  EmbedBuilder,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  MessageFlags,
} = require("discord.js");
const store = require("../../utils/movieNightStore");
const { getSettings } = require("../../utils/guildSettings");
const { tmdbApiKey } = require("../../config");

const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE_URL = "https://image.tmdb.org/t/p/w500";
const DEFAULT_LOCATION = "Movie Night";
// The rating poll is counted (and removed) this long after it's posted
const RATING_POLL_MS = 60 * 1000;
const MAX_POLL_ANSWERS = 10;

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RESOLVE_ERRORS = {
  empty: "Provide a movie name or IMDb URL.",
  no_search_result: "No movie found for that search.",
  not_found: "Movie not found.",
  network_error: "Couldn't reach the movie database (TMDb). Try again in a bit.",
};

/** Call a TMDb API path. Throws if the API is unreachable or returns an error status. */
async function tmdbFetch(path) {
  const url = new URL(`${TMDB_BASE_URL}${path}`);
  url.searchParams.set("api_key", tmdbApiKey);
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`TMDb API returned ${response.status} for ${path}`);
  return response.json();
}

/** The fields of a TMDb /movie/{id} (with credits) response that are used here */
function mapTmdbMovieDetails(details) {
  const crew = details.credits?.crew || [];
  return {
    title: details.title,
    year: details.release_date ? Number(details.release_date.slice(0, 4)) : null,
    runtimeMinutes: details.runtime || null,
    plot: details.overview || null,
    genres: (details.genres || []).map((g) => g.name),
    rating: details.vote_average || null,
    voteCount: details.vote_count || null,
    directors: crew.filter((c) => c.job === "Director").map((c) => c.name),
    writers: crew.filter((c) => c.department === "Writing").map((c) => c.name),
    stars: (details.credits?.cast || []).slice(0, 5).map((c) => c.name),
    countries: (details.production_countries || []).map((c) => c.name),
    languages: (details.spoken_languages || []).map((l) => l.english_name || l.name),
    poster: details.poster_path ? `${TMDB_IMAGE_BASE_URL}${details.poster_path}` : null,
    imdbId: details.imdb_id || null,
  };
}

/**
 * Full movie details by IMDb ID (tt#######). Null if TMDb doesn't know it; throws on network/API errors.
 */
async function fetchByImdbId(imdbId) {
  const found = await tmdbFetch(`/find/${imdbId}?external_source=imdb_id`);
  const movie = (found.movie_results || [])[0];
  if (!movie) return null;
  return mapTmdbMovieDetails(await tmdbFetch(`/movie/${movie.id}?append_to_response=credits`));
}

/**
 * Resolve a movie from an IMDb URL or a search query (movie name).
 * @returns {Promise<{ok: true, movie: object}|{ok: false, error: string}>}
 */
async function resolveMovie(input) {
  const trimmed = (input || "").trim();
  if (!trimmed) return { ok: false, error: "empty" };
  const imdbMatch = trimmed.match(/https?:\/\/(?:www\.|m\.)?imdb\.com\/title\/(tt\d+)/i);

  let movie;
  try {
    if (imdbMatch) {
      movie = await fetchByImdbId(imdbMatch[1]);
    } else {
      const results = await tmdbFetch(`/search/movie?query=${encodeURIComponent(trimmed)}`);
      const first = (results.results || [])[0];
      if (!first) return { ok: false, error: "no_search_result" };
      movie = mapTmdbMovieDetails(await tmdbFetch(`/movie/${first.id}?append_to_response=credits`));
    }
  } catch (err) {
    console.error("Error contacting TMDb API:", err.message);
    return { ok: false, error: "network_error" };
  }
  if (!movie?.imdbId) return { ok: false, error: "not_found" };
  return { ok: true, movie };
}

function eventDescription(movie) {
  const join = (list) => list?.join(", ") || "N/A";
  let plot = movie.plot || "";
  if (plot.length > 500) {
    const cut = plot.slice(0, 500);
    plot = `${cut.lastIndexOf(" ") > 0 ? cut.slice(0, cut.lastIndexOf(" ")) : cut}...`;
  }
  const rating = movie.rating ? `${Number(movie.rating).toFixed(1)}/10 (${movie.voteCount} votes)` : "N/A";
  return [
    plot ? `\n*${plot}*\n` : "",
    `**Genres:** ${join(movie.genres)}`,
    `**Duration:** ${movie.runtimeMinutes ?? "N/A"} minutes`,
    `**Directors:** ${join(movie.directors)}`,
    `**Writers:** ${join(movie.writers)}`,
    `**Stars:** ${join(movie.stars)}`,
    `**Country:** ${join(movie.countries)}`,
    `**Languages:** ${join(movie.languages)}`,
    `**TMDb Rating:** ${rating}`,
  ].join("\n");
}

/** Create the Discord event for a movie and remember it */
async function createMovieNightEvent(interaction, movie, suggestedBy) {
  const start = Date.now() + 5_000;
  const end = start + (movie.runtimeMinutes ? movie.runtimeMinutes : 120) * 60_000;
  const event = await interaction.guild.scheduledEvents.create({
    name: `Movie Night: ${movie.title} (${movie.year ?? "N/A"})`.slice(0, 100),
    scheduledStartTime: start,
    scheduledEndTime: end,
    privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
    entityType: GuildScheduledEventEntityType.External,
    entityMetadata: { location: getSettings(interaction.guildId).movieLocation || DEFAULT_LOCATION },
    description: eventDescription(movie).slice(0, 1000),
    image: movie.poster,
    reason: `Movie Night: ${movie.title}`,
  });
  store.addNight({
    eventId: event.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    imdbId: movie.imdbId,
    title: movie.title,
    suggestedBy,
  });
}

/** Count a rating poll, store the score and remove the poll message */
async function finalizeRatingPoll(client, night) {
  const channel = await client.channels.fetch(night.ratingPollChannelId).catch(() => null);
  const message = await channel?.messages.fetch(night.ratingPollMessageId).catch(() => null);
  if (!message?.poll) {
    // The poll is gone; the night can be rated again
    store.setRatingPoll(night.eventId, null, null, null);
    return;
  }
  if (!message.poll.resultsFinalized) {
    try {
      await message.poll.end();
    } catch (err) {
      console.error("Error ending rating poll:", err.message);
    }
  }
  const answers = [...message.poll.answers.values()].sort((a, b) => a.id - b.id);
  let total = 0;
  let votes = 0;
  answers.forEach((answer, i) => {
    total += (i + 1) * (answer.voteCount ?? 0);
    votes += answer.voteCount ?? 0;
  });
  if (votes > 0) store.setRating(night, total / votes, votes);
  else store.setRatingPoll(night.eventId, null, null, null); // nobody voted: can be rated again

  await sleep(5000);
  await message.delete().catch((err) => console.error("Error deleting rating poll message:", err.message));
}

function scheduleFinalize(client, night) {
  const delay = Math.max(0, (night.ratingPollEndsAt ?? Date.now()) - Date.now());
  setTimeout(() => {
    const current = store.getNight(night.eventId);
    if (current?.ratingPollMessageId && current.ratingVotes == null) {
      finalizeRatingPoll(client, current).catch((err) => console.error("Error finalizing rating poll:", err));
    }
  }, delay);
}

/** After a restart: pick up rating polls that were still running */
function restoreRatingPolls(client) {
  for (const night of store.openRatingPolls()) scheduleFinalize(client, night);
}

const data = new SlashCommandBuilder()
  .setName("movienight")
  .setDescription("Movie Night commands")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) => sub.setName("vote").setDescription("Create a poll to vote on which movie to watch"))
  .addSubcommand((sub) =>
    sub
      .setName("start")
      .setDescription("Start the movie night with the poll's winner")
      .addStringOption((option) =>
        option.setName("movie").setDescription("Force a specific movie by name or IMDb URL (skips the poll)"),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("suggest")
      .setDescription("Add a movie to the suggestion list")
      .addStringOption((option) => option.setName("imdb_url").setDescription("The IMDb URL of the movie"))
      .addStringOption((option) => option.setName("movie_name").setDescription("Search by movie name")),
  )
  .addSubcommand((sub) => sub.setName("undo").setDescription("Undo the last suggestion you made"))
  .addSubcommand((sub) => sub.setName("history").setDescription("Show last watched movies and our ratings"))
  .addSubcommand((sub) => sub.setName("top").setDescription("Our best rated movies of all time, and who picks best"))
  .addSubcommand((sub) =>
    sub.setName("rate").setDescription("Create a rating poll for the most recent night that has no rating yet"),
  );

async function handleVote(interaction) {
  const movies = store.unwatchedMovies(interaction.guildId);
  if (movies.length === 0) {
    return interaction.reply(ephemeral("No movies to vote on. Add some with `/movienight suggest`."));
  }
  // Polls have at most 10 answers; shuffle so it varies each time
  const shuffled = [...movies];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const response = await interaction.reply({
    withResponse: true,
    poll: {
      allowMultiselect: true,
      answers: shuffled.slice(0, MAX_POLL_ANSWERS).map((m) => ({ text: m.title.slice(0, 55) })),
      duration: 1,
      question: { text: "What movie should we watch?" },
    },
  });
  const message = response.resource.message;
  store.setPoll(interaction.guildId, message.channelId, message.id, interaction.user.id);
}

async function handleStart(interaction) {
  const guildId = interaction.guildId;
  const forced = interaction.options.getString("movie");

  if (forced) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await resolveMovie(forced);
    if (!result.ok) return interaction.editReply(RESOLVE_ERRORS[result.error] || "Could not resolve movie.");
    const { movie } = result;
    let suggestedBy = interaction.user.id;
    const existing = store.findUnwatched(guildId, movie.imdbId);
    if (existing) suggestedBy = existing.suggestedBy;
    else store.addMovie(guildId, movie.imdbId, movie.title, interaction.user.id);
    await createMovieNightEvent(interaction, movie, suggestedBy);
    return interaction.editReply(`Movie night started with **${movie.title}**.`);
  }

  const poll = store.getPoll(guildId);
  if (!poll) return interaction.reply(ephemeral("No active poll found. Start one with `/movienight vote`."));
  if (poll.createdBy !== interaction.user.id) {
    return interaction.reply(ephemeral("Only the person who started the vote can start the movie night."));
  }
  // Polls imported from old versions don't know their channel
  const channel = poll.channelId
    ? await interaction.client.channels.fetch(poll.channelId).catch(() => null)
    : interaction.channel;
  const message = await channel?.messages.fetch(poll.messageId).catch(() => null);
  if (!message?.poll || message.poll.resultsFinalized) {
    store.clearPoll(guildId);
    return interaction.reply(ephemeral("No active poll found. Start one with `/movienight vote`."));
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await message.poll.end();
  store.clearPoll(guildId);

  let winner = null;
  for (const answer of message.poll.answers.values()) {
    if (!winner || answer.voteCount > winner.voteCount) winner = answer;
  }
  const movie = store
    .unwatchedMovies(guildId)
    .find((m) => m.title.slice(0, 55) === winner?.text);

  // Remove the poll after a moment, so people see it end
  sleep(5000)
    .then(() => message.delete())
    .catch((err) => console.error("Error deleting movie poll:", err.message));

  if (!movie) return interaction.editReply("The winning movie isn't on the list anymore.");
  let details;
  try {
    details = await fetchByImdbId(movie.imdbId);
  } catch (err) {
    console.error("Error contacting TMDb API:", err.message);
    return interaction.editReply(RESOLVE_ERRORS.network_error);
  }
  if (!details) return interaction.editReply("Movie not found.");
  await createMovieNightEvent(interaction, details, movie.suggestedBy);
  await interaction.editReply(`Movie night started with **${details.title}**.`);
}

async function handleSuggest(interaction) {
  const imdbUrl = interaction.options.getString("imdb_url");
  const query = interaction.options.getString("movie_name");
  if (!imdbUrl === !query) {
    return interaction.reply(ephemeral("Provide either **imdb_url** or **movie_name** (one of them)."));
  }
  if (imdbUrl && !/https?:\/\/(?:www\.|m\.)?imdb\.com\/title\/tt\d+/i.test(imdbUrl)) {
    return interaction.reply(ephemeral("Invalid IMDb URL."));
  }

  await interaction.deferReply();
  const result = await resolveMovie(imdbUrl || query);
  if (!result.ok) {
    await interaction.deleteReply().catch(() => {});
    return interaction.followUp(ephemeral(RESOLVE_ERRORS[result.error] || "Could not resolve movie."));
  }
  const { movie } = result;
  if (store.findUnwatched(interaction.guildId, movie.imdbId)) {
    await interaction.deleteReply().catch(() => {});
    return interaction.followUp(ephemeral(`**${movie.title}** has already been suggested.`));
  }
  store.addMovie(interaction.guildId, movie.imdbId, movie.title, interaction.user.id);

  const embed = new EmbedBuilder()
    .setTitle(movie.title)
    .setDescription(movie.plot || null)
    .setThumbnail(movie.poster)
    .setURL(`https://www.imdb.com/title/${movie.imdbId}/`)
    .setFooter({
      text: `TMDb Rating: ${Number(movie.rating || 0).toFixed(1)}/10 (${movie.voteCount || 0} votes)`,
    });
  await interaction.editReply({ content: "New movie suggested:", embeds: [embed] });
}

async function handleHistory(interaction) {
  const nights = store.history(interaction.guildId, 15);
  if (nights.length === 0) return interaction.reply(ephemeral("No watched movies yet."));
  const lines = nights.map((n, i) =>
    n.ratingVotes == null
      ? `${i + 1}. **${n.title}** — not rated yet`
      : `${i + 1}. **${n.title}** — ${Number(n.ratingScore).toFixed(1)}/10 (${n.ratingVotes} votes)`,
  );
  const embed = new EmbedBuilder().setTitle("Movie Night history").setDescription(lines.join("\n")).setTimestamp();
  await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

async function handleTop(interaction) {
  const top = store.topRated(interaction.guildId, 10);
  if (top.length === 0) return interaction.reply(ephemeral("No rated movies yet. Rate one with `/movienight rate`."));
  const medal = (i) => ["🥇", "🥈", "🥉"][i] ?? `${i + 1}.`;
  const pickers = store
    .suggesterAverages(interaction.guildId)
    .slice(0, 5)
    .map((p, i) => `${medal(i)} <@${p.userId}> · ${p.avg.toFixed(1)}/10 over ${p.n} ${p.n === 1 ? "movie" : "movies"}`);
  const embed = new EmbedBuilder()
    .setTitle("🏆 Our best movies")
    .setDescription(
      top
        .map(
          (n, i) =>
            `${medal(i)} [**${n.title}**](https://www.imdb.com/title/${n.imdbId}/) · ` +
            `${Number(n.ratingScore).toFixed(1)}/10 (${n.ratingVotes} votes)`,
        )
        .join("\n"),
    )
    .addFields({ name: "🎯 Best pickers (average rating)", value: pickers.join("\n") || "Nobody yet" });
  await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}

async function handleRate(interaction) {
  const night = store.latestUnrated(interaction.guildId);
  if (!night) return interaction.reply(ephemeral("No night without a rating found."));
  if (night.ratingPollEndsAt) return interaction.reply(ephemeral(`There's already a rating poll for **${night.title}**.`));

  const response = await interaction.reply({
    withResponse: true,
    poll: {
      question: { text: `How much did you enjoy "${night.title}"?`.slice(0, 300) },
      answers: Array.from({ length: 10 }, (_, i) => ({ text: String(i + 1) })),
      duration: 1,
      allowMultiselect: false,
    },
  });
  const message = response.resource.message;
  const endsAt = Date.now() + RATING_POLL_MS;
  store.setRatingPoll(night.eventId, message.channelId, message.id, endsAt);
  scheduleFinalize(interaction.client, { ...night, ratingPollEndsAt: endsAt });
}

async function handleUndo(interaction) {
  const last = store.lastSuggestion(interaction.guildId, interaction.user.id);
  if (!last) return interaction.reply(ephemeral("No suggestions to undo."));
  store.deleteMovie(last.id);
  await interaction.reply({ content: `Suggestion for **${last.title}** removed.` });
}

const HANDLERS = {
  vote: handleVote,
  start: handleStart,
  suggest: handleSuggest,
  history: handleHistory,
  top: handleTop,
  rate: handleRate,
  undo: handleUndo,
};

module.exports = {
  data,
  restoreRatingPolls,
  fetchByImdbId,
  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (["start", "suggest"].includes(sub) && !tmdbApiKey) {
      return interaction.reply(ephemeral("Movie night needs a TMDb API key (TMDB_API_KEY) on the bot."));
    }
    return HANDLERS[sub](interaction);
  },
};
