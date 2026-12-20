const {
  SlashCommandBuilder,
  InteractionContextType,
  EmbedBuilder,
  MessageFlags,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
} = require("discord.js");
const stats = require("../../utils/stats");
const { voiceName } = require("../../utils/ttsVoices");
const { formatDuration } = require("../../utils/time");

// /stats: leaderboards for a period. /wrapped: the year in review.
// Both read the activity log (utils/activity.js), which started when this
// version of the bot was first run.

const ACCENT = 0xeb459e;
const noPings = { parse: [] };
const n = (x) => Number(x).toLocaleString("en-US");
const ts = (ms, style = "D") => `<t:${Math.floor(ms / 1000)}:${style}>`;
const plural = (count, word, words = `${word}s`) => `${n(count)} ${count === 1 ? word : words}`;
const rank = (r) => (r ? ` · #${r}` : "");
// "2026-12-13" -> "13 Dec"
const shortDate = (date) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

const numbered = (rows, line, empty = "Nothing yet") =>
  rows.length ? rows.map((r, i) => `${i + 1}. ${line(r)}`).join("\n").slice(0, 1024) : empty;

const periodOption = (opt) =>
  opt
    .setName("period")
    .setDescription("Which time (default: the last 7 days)")
    .addChoices(...Object.entries(stats.PERIODS).map(([value, name]) => ({ name, value })));

const statsData = new SlashCommandBuilder()
  .setName("stats")
  .setDescription("Soundboard, TTS and voice stats")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub.setName("server").setDescription("Top sounds and leaderboards").addStringOption(periodOption),
  )
  .addSubcommand((sub) =>
    sub
      .setName("user")
      .setDescription("Someone's stats (yours by default)")
      .addUserOption((opt) => opt.setName("user").setDescription("Who (default: you)"))
      .addStringOption(periodOption),
  )
  .addSubcommand((sub) => sub.setName("unplayed").setDescription("Sounds nobody has played (since tracking started)"));

const yearOption = (opt) =>
  opt.setName("year").setDescription("Which year (default: the latest)").setAutocomplete(true);

const wrappedData = new SlashCommandBuilder()
  .setName("wrapped")
  .setDescription("The year in review")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName("me")
      .setDescription("Your year: voice time, top sounds, TTS and more")
      .addUserOption((opt) => opt.setName("user").setDescription("Someone else's Wrapped"))
      .addIntegerOption(yearOption),
  )
  .addSubcommand((sub) =>
    sub.setName("server").setDescription("The whole server's year").addIntegerOption(yearOption),
  );

function sinceFooter(guildId) {
  const since = stats.trackingSince(guildId);
  return since
    ? `Tracking since ${new Date(since).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`
    : "Tracking starts now";
}

// "Talked for 46m in 1 session" or "Talked for 3h 10m over 4 sessions (longest 1h 20m)"
function talkedFor(a) {
  if (a.sessions === 1) return `Talked for **${formatDuration(a.activeMs)}** in 1 session`;
  return (
    `Talked for **${formatDuration(a.activeMs)}** over ${plural(a.sessions, "session")} ` +
    `(longest **${formatDuration(a.longest.ms)}**)`
  );
}

function voiceLine(s) {
  if (!s.voiceActivity.sessions) return "🎙️ Nobody has been in voice yet";
  return `🎙️ ${talkedFor(s.voiceActivity)} · **${formatDuration(s.voiceMs)}** combined for everyone`;
}

async function handleServer(interaction) {
  const guildId = interaction.guildId;
  const { from, to, label } = stats.periodRange(guildId, interaction.options.getString("period") ?? "week");
  const s = stats.serverStats(guildId, from, to, 10);
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(`📊 ${interaction.guild.name}: ${label}`)
    .setDescription(
      [
        `**${n(s.counts.sound)}** sounds played · **${n(s.counts.tts)}** TTS messages`,
        voiceLine(s),
      ].join("\n"),
    )
    .addFields(
      { name: "🔊 Top sounds", value: numbered(s.topSounds, (r) => `**${r.name}** · ${n(r.n)}`), inline: true },
      {
        name: "🎙️ Most time in voice",
        value: numbered(s.topVoiceTime.slice(0, 10), (r) => `<@${r.userId}> · ${formatDuration(r.ms)}`),
        inline: true,
      },
      { name: "\u200b", value: "\u200b" },
      { name: "🎛️ Most sounds played", value: numbered(s.topPlayers.slice(0, 5), (r) => `<@${r.userId}> · ${n(r.n)}`), inline: true },
      { name: "🗣️ Most TTS", value: numbered(s.topTts.slice(0, 5), (r) => `<@${r.userId}> · ${n(r.n)}`), inline: true },
      {
        name: "🎤 Top voices",
        value: numbered(s.topVoices.slice(0, 5), (r) => `${voiceName(r.voiceId, guildId)} · ${n(r.n)}`),
        inline: true,
      },
    )
    .setFooter({ text: sinceFooter(guildId) });
  await interaction.reply({ embeds: [embed], allowedMentions: noPings });
}

async function handleUser(interaction) {
  const guildId = interaction.guildId;
  const user = interaction.options.getUser("user") ?? interaction.user;
  const member = interaction.options.getMember("user") ?? (user.id === interaction.user.id ? interaction.member : null);
  if (user.bot) return interaction.reply({ content: "Bots don't have stats.", flags: MessageFlags.Ephemeral });
  const { from, to, label } = stats.periodRange(guildId, interaction.options.getString("period") ?? "week");
  const s = stats.userStats(guildId, user.id, from, to, 5);

  const lines = [
    `🎙️ **${formatDuration(s.voiceMs)}** in voice${rank(s.voiceRank)}`,
    `🎛️ **${plural(s.counts.sound, "sound")}** played${rank(s.soundRank)}`,
    `🗣️ **${plural(s.counts.tts, "TTS message")}**${rank(s.ttsRank)}` +
      (s.replayedByOthers ? ` · replayed ${plural(s.replayedByOthers, "time")} by others` : ""),
  ];
  if (s.counts.entrance) lines.push(`🚪 Entrance played **${plural(s.counts.entrance, "time")}**`);
  if (s.uploadsPlayedByOthers) lines.push(`📤 Their uploads were played **${plural(s.uploadsPlayedByOthers, "time")}** by others`);

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setAuthor({ name: `${member?.displayName ?? user.globalName ?? user.username}: ${label}`, iconURL: user.displayAvatarURL() })
    .setDescription(lines.join("\n"))
    .addFields(
      { name: "🔊 Top sounds", value: numbered(s.topSounds, (r) => `**${r.name}** · ${n(r.n)}`), inline: true },
      {
        name: "🎤 Favourite voices",
        value: numbered(s.topVoices, (r) => `${voiceName(r.voiceId, guildId)} · ${n(r.n)}`),
        inline: true,
      },
    )
    .setFooter({ text: `#n = place on the server · ${sinceFooter(guildId)}` });
  await interaction.reply({ embeds: [embed], allowedMentions: noPings });
}

async function handleUnplayed(interaction) {
  const list = stats.unplayedSounds(interaction.guildId);
  const since = sinceFooter(interaction.guildId).toLowerCase();
  const content = list.length
    ? `🦗 **${plural(list.length, "sound")}** nobody has played (${since}):\n` +
      list.map((s) => `\`${s.name}\``).join(" · ")
    : "Every sound has been played at least once!";
  await interaction.reply({ content: content.slice(0, 2000), flags: MessageFlags.Ephemeral });
}

// ── /wrapped ──────────────────────────────────────────────────────────────

const text = (content) => new TextDisplayBuilder({ content });
const gap = () => new SeparatorBuilder({ spacing: SeparatorSpacingSize.Large, divider: true });

function coverageNote(w) {
  if (!w.trackingSince) return "-# Nothing tracked yet: stats are collected from now on.";
  if (w.trackingSince > w.from) return `-# Tracking started ${ts(w.trackingSince)}, so this covers the time since then.`;
  return null;
}

function buildContainer(sections) {
  const container = new ContainerBuilder().setAccentColor(ACCENT);
  sections.filter(Boolean).forEach((section, i) => {
    if (i > 0) container.addSeparatorComponents(gap());
    container.addTextDisplayComponents(text(section.slice(0, 3800)));
  });
  return container;
}

function wrappedMovies(m, userId) {
  if (!m.count) return null;
  const lines = [`## Movie nights`, `**${plural(m.count, "movie")}** watched together`];
  if (userId) {
    if (m.yours) lines.push(`**${m.yours}** of them ${m.yours === 1 ? "was" : "were"} your pick`);
    if (m.yourBest) lines.push(`Your best pick: **${m.yourBest.title}** (${m.yourBest.score.toFixed(1)}/10)`);
  } else {
    if (m.best) lines.push(`Best rated: **${m.best.title}** (${m.best.score.toFixed(1)}/10)`);
    if (m.worst) lines.push(`Worst rated: **${m.worst.title}** (${m.worst.score.toFixed(1)}/10)`);
    if (m.topSuggesters.length) {
      lines.push(`Top picker: <@${m.topSuggesters[0].userId}> (${plural(m.topSuggesters[0].n, "movie")})`);
    }
  }
  return lines.join("\n");
}

function userWrappedSections(w, name, guildId) {
  const voice = [`## Voice`, `**${formatDuration(w.voiceMs)}** in voice${rank(w.voiceRank)}`];
  if (w.longest) voice.push(`Longest session: **${formatDuration(w.longest.ms)}** on ${ts(w.longest.start)}`);
  if (w.topChannel) voice.push(`Favourite channel: <#${w.topChannel.channelId}>`);
  if (w.topWeekday) {
    voice.push(
      `Most active on **${stats.WEEKDAY_NAMES[w.topWeekday.weekday]}s**` +
        (w.usualHour != null ? `, usually joining around **${String(w.usualHour).padStart(2, "0")}:00**` : ""),
    );
  }

  const sound = [`## Soundboard`, `**${plural(w.counts.sound, "sound")}** played${rank(w.soundRank)}`];
  if (w.topSounds.length) sound.push(numbered(w.topSounds, (r) => `**${r.name}** · ${plural(r.n, "play")}`));
  if (w.counts.entrance) sound.push(`Your entrance played **${plural(w.counts.entrance, "time")}**`);
  if (w.uploadsPlayedByOthers) sound.push(`Others played your uploads **${plural(w.uploadsPlayedByOthers, "time")}**`);

  const tts = [`## TTS`, `**${plural(w.counts.tts, "message")}**${rank(w.ttsRank)}`];
  if (w.topVoices[0]) tts.push(`Favourite voice: **${voiceName(w.topVoices[0].voiceId, guildId)}**`);
  if (w.replayedByOthers) tts.push(`Others replayed your messages **${plural(w.replayedByOthers, "time")}**`);

  return [
    [`# ${name}'s ${w.year} Wrapped`, coverageNote(w)].filter(Boolean).join("\n"),
    voice.join("\n"),
    sound.join("\n"),
    w.counts.tts || w.replayedByOthers ? tts.join("\n") : null,
    wrappedMovies(w.movies, w.userId),
  ];
}

function serverWrappedSections(w, guildName, guildId) {
  const intro = [
    `# ${guildName} Wrapped ${w.year}`,
    coverageNote(w),
    w.voiceActivity.sessions ? talkedFor(w.voiceActivity) : null,
    `**${formatDuration(w.voiceMs)}** of hanging out combined, by **${plural(w.people, "person", "people")}**`,
    `**${n(w.counts.sound)}** sounds played · **${n(w.counts.tts)}** TTS messages · **${n(w.counts.entrance)}** entrances`,
  ];
  const tts = [`## TTS`, numbered(w.topTts, (r) => `<@${r.userId}> · ${plural(r.n, "message")}`)];
  if (w.topVoices[0]) {
    tts.push(`Favourite voice: **${voiceName(w.topVoices[0].voiceId, guildId)}** (${plural(w.topVoices[0].n, "message")})`);
  }
  const days = [];
  if (w.busiestDay) days.push(`Busiest day: **${shortDate(w.busiestDay.date)}** where you talked for ${formatDuration(w.busiestDay.ms)}`);
  if (w.topChannel) days.push(`Favourite channel: <#${w.topChannel.channelId}>`);

  return [
    intro.filter(Boolean).join("\n"),
    `## Top sounds\n${numbered(w.topSounds, (r) => `**${r.name}** · ${plural(r.n, "play")}`)}`,
    `## Most time in voice\n${numbered(w.topVoiceTime, (r) => `<@${r.userId}> · ${formatDuration(r.ms)}`)}`,
    `## Soundboard spammers\n${numbered(w.topPlayers, (r) => `<@${r.userId}> · ${plural(r.n, "sound")}`)}`,
    tts.join("\n"),
    days.length ? `## Highlights\n${days.join("\n")}` : null,
    wrappedMovies(w.movies, null),
  ];
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

async function handleWrapped(interaction) {
  const guildId = interaction.guildId;
  const years = stats.wrappedYears(guildId);
  if (years.length === 0) {
    const { year, month } = stats.firstWrappedRelease(guildId);
    return interaction.reply({
      content: `There's no Wrapped for this server yet. The first one, for ${year}, comes out in ${MONTHS[month - 1]} ${year}.`,
      flags: MessageFlags.Ephemeral,
    });
  }
  const year = interaction.options.getInteger("year") ?? years.at(-1);
  if (!years.includes(year)) {
    return interaction.reply({
      content: `There's no Wrapped for ${year}. Pick one of: ${years.join(", ")}.`,
      flags: MessageFlags.Ephemeral,
    });
  }
  let sections;
  if (interaction.options.getSubcommand() === "server") {
    sections = serverWrappedSections(stats.serverWrapped(guildId, year), interaction.guild.name, guildId);
  } else {
    const user = interaction.options.getUser("user") ?? interaction.user;
    if (user.bot) return interaction.reply({ content: "Bots don't get a Wrapped.", flags: MessageFlags.Ephemeral });
    const member = interaction.options.getMember("user") ?? (user.id === interaction.user.id ? interaction.member : null);
    const name = member?.displayName ?? user.globalName ?? user.username;
    sections = userWrappedSections(stats.userWrapped(guildId, user.id, year), name, guildId);
  }
  await interaction.reply({
    components: [buildContainer(sections)],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: noPings,
  });
}

module.exports = [
  {
    data: statsData,
    async execute(interaction) {
      switch (interaction.options.getSubcommand()) {
        case "server":
          return handleServer(interaction);
        case "user":
          return handleUser(interaction);
        case "unplayed":
          return handleUnplayed(interaction);
      }
    },
  },
  {
    data: wrappedData,
    // Only registered with Discord once some server has a Wrapped to show
    // (see utils/commandSync.js), so nobody sees it before then
    available: () => stats.latestWrappedYear() != null,
    async autocomplete(interaction) {
      await interaction.respond(
        stats
          .wrappedYears(interaction.guildId)
          .reverse()
          .filter((y) => String(y).includes(String(interaction.options.getFocused())))
          .slice(0, 25)
          .map((y) => ({ name: String(y), value: y })),
      );
    },
    execute: handleWrapped,
  },
];
