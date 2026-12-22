const { SlashCommandBuilder, InteractionContextType, MessageFlags } = require("discord.js");
const { requireFeature } = require("../../utils/featureRoles");
const { playSound, VoiceError } = require("../../utils/voiceManager");
const freesound = require("../../utils/freesound");
const { atVolume } = require("../../utils/tts");

// /sfx: find a sound on freesound.org and play it, without adding it to the
// soundboard. The reply shows the [sfx id] tag to use it in TTS messages.

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });
// Fewer letters than this give too broad a search to be worth a request
const MIN_QUERY = 3;
// Discord drops autocomplete answers after 3 seconds
const AUTOCOMPLETE_TIMEOUT_MS = 2500;

const data = new SlashCommandBuilder()
  .setName("sfx")
  .setDescription("Play a sound effect from freesound.org (not saved to the soundboard)")
  .setContexts(InteractionContextType.Guild)
  .addStringOption((opt) =>
    opt
      .setName("sound")
      .setDescription("Search Freesound and pick one, or type words to play the best match")
      .setRequired(true)
      .setMaxLength(36)
      .setAutocomplete(true),
  )
  .addNumberOption((opt) =>
    opt.setName("volume").setDescription("From 0 (silent) to 1 (full, the default)").setMinValue(0).setMaxValue(1),
  );

const seconds = (d) => (d == null ? "" : d < 10 ? `${d.toFixed(1)}s` : `${Math.round(d)}s`);
const choiceName = (s) => {
  const suffix = ` · ${seconds(s.duration)} · ${s.username}`;
  return `${s.name.slice(0, 100 - suffix.length)}${suffix}`.slice(0, 100);
};

module.exports = {
  data,
  available: freesound.enabled,
  async autocomplete(interaction) {
    const query = interaction.options.getFocused().trim();
    if (query.length < MIN_QUERY) return interaction.respond([]);
    try {
      const results = await freesound.search(query, {
        limit: 25,
        timeout: AUTOCOMPLETE_TIMEOUT_MS,
        use: "autocomplete",
      });
      return interaction.respond(results.map((s) => ({ name: choiceName(s), value: String(s.id) })));
    } catch {
      // Over budget or slow: typing the words and sending still plays the best match
      return interaction.respond([]).catch(() => {});
    }
  },
  async execute(interaction) {
    if (!(await requireFeature(interaction, "soundboard"))) return;
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) return interaction.reply(ephemeral("You need to be in a voice channel to play sounds!"));

    // A picked suggestion is a Freesound id; typed words play the best match
    const input = interaction.options.getString("sound").trim();
    // Downloading can take longer than Discord's 3 seconds
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let sound;
    try {
      sound = await freesound.resolve(input);
    } catch (error) {
      if (error instanceof freesound.SfxError) return interaction.editReply(`⚠️ ${error.message}`);
      throw error;
    }

    const volume = interaction.options.getNumber("volume") ?? 1;
    try {
      playSound(voiceChannel, await atVolume(sound.file, volume), true);
    } catch (error) {
      if (error instanceof VoiceError) return interaction.editReply(error.message);
      throw error;
    }
    const tag = volume === 1 ? `[sfx ${sound.id}]` : `[volume ${volume}] [sfx ${sound.id}]`;
    await interaction.editReply(`🔊 Playing ${freesound.creditLink(sound)}\nUse it in TTS with \`${tag}\``);
  },
};
