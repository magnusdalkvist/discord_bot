const {
  SlashCommandBuilder,
  InteractionContextType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
} = require("discord.js");
const { requireFeature, hasPermission } = require("../../utils/featureRoles");
const { getTimezone } = require("../../utils/guildSettings");
const sounds = require("../../utils/sounds");
const { cleanText } = require("../../utils/tts");
const { parseVoiceTags, MAX_SCRIPT_LENGTH } = require("../../utils/ttsScript");
const { resolveVoiceInput, suggestVoices, getUserVoice } = require("../../utils/ttsVoices");
const scheduler = require("../../utils/scheduler");

// /schedule add|list|remove: play a sound or TTS message at a time of day

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const canManage = (member) => hasPermission(member, PermissionFlagsBits.ManageGuild);
const when = (ms) => (ms ? `<t:${Math.floor(ms / 1000)}:R>` : "never");

const data = new SlashCommandBuilder()
  .setName("schedule")
  .setDescription("Play a sound or TTS message at a set time")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName("add")
      .setDescription("Schedule a sound or TTS message (plays only if someone is in voice)")
      .addStringOption((opt) =>
        opt.setName("time").setDescription("Time of day, e.g. 17:00 (server time zone)").setRequired(true).setMaxLength(5),
      )
      .addStringOption((opt) =>
        opt
          .setName("repeat")
          .setDescription("Which days")
          .setRequired(true)
          .addChoices(...Object.entries(scheduler.DAYS).map(([value, { label }]) => ({ name: label, value }))),
      )
      .addStringOption((opt) =>
        opt.setName("sound").setDescription("A soundboard sound to play").setAutocomplete(true),
      )
      .addStringOption((opt) =>
        opt
          .setName("text")
          .setDescription("Or a TTS message, with the same tags as /tts say")
          .setMaxLength(MAX_SCRIPT_LENGTH),
      )
      .addStringOption((opt) =>
        opt.setName("voice").setDescription("Starting voice for the TTS message (default: yours)").setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) => sub.setName("list").setDescription("Show the scheduled sounds"))
  .addSubcommand((sub) =>
    sub
      .setName("remove")
      .setDescription("Remove a scheduled sound (yours, or any if you can manage the server)")
      .addStringOption((opt) =>
        opt.setName("which").setDescription("The schedule").setRequired(true).setAutocomplete(true),
      ),
  );

async function handleAdd(interaction) {
  const guildId = interaction.guildId;
  const time = scheduler.parseTime(interaction.options.getString("time"));
  if (!time) return interaction.reply(ephemeral("That's not a time. Use 24-hour time like `07:30` or `17:00`."));
  const days = interaction.options.getString("repeat");
  const soundInput = interaction.options.getString("sound");
  const rawText = interaction.options.getString("text");
  if (!soundInput === !rawText) return interaction.reply(ephemeral("Pick either a **sound** or a **text** (one of them)."));
  if (!scheduler.canAddSchedule(guildId)) {
    return interaction.reply(ephemeral(`This server has ${scheduler.MAX_PER_GUILD} schedules already. Remove one first.`));
  }

  let entry;
  if (soundInput) {
    if (!(await requireFeature(interaction, "soundboard"))) return;
    const sound = sounds.getSound(guildId, soundInput);
    if (!sound) return interaction.reply(ephemeral("That sound doesn't exist. Pick one from the list."));
    entry = { soundId: sound.id };
  } else {
    if (!(await requireFeature(interaction, "tts"))) return;
    // {name} isn't filled in here: there's nobody joining
    const text = cleanText(rawText, interaction.guild);
    const voiceInput = interaction.options.getString("voice");
    let voiceId = getUserVoice(guildId, interaction.user.id);
    if (voiceInput) {
      const voice = await resolveVoiceInput(guildId, voiceInput).catch(() => null);
      if (!voice) return interaction.reply(ephemeral(`Unknown voice "${voiceInput}". Pick one from the list.`));
      voiceId = voice.id;
    }
    const parsed = parseVoiceTags(text, voiceId, { guildId });
    if (parsed.error) return interaction.reply(ephemeral(parsed.error));
    entry = { text, voiceId };
  }

  const schedule = scheduler.addSchedule({ guildId, createdBy: interaction.user.id, time, days, ...entry });
  await interaction.reply(
    ephemeral(
      `⏰ Scheduled: **${scheduler.describe(schedule)}** (${getTimezone(guildId)})\n` +
        `Next time: ${when(scheduler.nextRun(schedule))}. It plays only if someone is in voice.`,
    ),
  );
}

async function handleList(interaction) {
  const list = scheduler.listSchedules(interaction.guildId);
  if (list.length === 0) return interaction.reply(ephemeral("Nothing scheduled. Add something with `/schedule add`."));
  const embed = new EmbedBuilder()
    .setTitle("⏰ Scheduled sounds")
    .setDescription(
      list
        .map((s) => `**${scheduler.describe(s)}** · by <@${s.createdBy}> · next ${when(scheduler.nextRun(s))}`)
        .join("\n")
        .slice(0, 4000),
    )
    .setFooter({ text: `Times are in ${getTimezone(interaction.guildId)} · change it with /settings timezone` });
  await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

async function handleRemove(interaction) {
  const guildId = interaction.guildId;
  const schedule = scheduler.listSchedules(guildId).find((s) => String(s.id) === interaction.options.getString("which"));
  if (!schedule) return interaction.reply(ephemeral("That schedule doesn't exist. Pick one from the list."));
  if (schedule.createdBy !== interaction.user.id && !canManage(interaction.member)) {
    return interaction.reply(ephemeral("You can only remove schedules you made."));
  }
  scheduler.removeSchedule(guildId, schedule.id);
  await interaction.reply(ephemeral(`🗑️ Removed **${scheduler.describe(schedule)}**.`));
}

module.exports = {
  data,
  async autocomplete(interaction) {
    const { guildId, user, member } = interaction;
    const focused = interaction.options.getFocused(true);
    if (focused.name === "sound") return interaction.respond(sounds.suggestSounds(guildId, focused.value));
    if (focused.name === "voice") return interaction.respond(suggestVoices(guildId, focused.value));
    if (focused.name === "which") {
      const q = focused.value.toLowerCase();
      const mayRemoveAll = canManage(member);
      return interaction.respond(
        scheduler
          .listSchedules(guildId)
          .filter((s) => mayRemoveAll || s.createdBy === user.id)
          .map((s) => ({ name: scheduler.describe(s).slice(0, 100), value: String(s.id) }))
          .filter((c) => c.name.toLowerCase().includes(q))
          .slice(0, 25),
      );
    }
    return interaction.respond([]);
  },
  async execute(interaction) {
    switch (interaction.options.getSubcommand()) {
      case "add":
        return handleAdd(interaction);
      case "list":
        return handleList(interaction);
      case "remove":
        return handleRemove(interaction);
    }
  },
};
