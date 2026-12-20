const {
  SlashCommandBuilder,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  InteractionContextType,
} = require("discord.js");
const { getSettings, getTimezone, updateSettings, ban, unban, listBans } = require("../../utils/guildSettings");
const { isValidTimeZone, localParts } = require("../../utils/time");
const { defaultTimezone } = require("../../config");

// All IANA zone names Node knows, for autocomplete
const TIME_ZONES = Intl.supportedValuesOf("timeZone");
const { hasPermission } = require("../../utils/featureRoles");
const { isBotOwner } = require("../../utils/owners");

const ROLE_SETTINGS = {
  tts: { key: "ttsRoleId", label: "TTS" },
  soundboard: { key: "soundboardRoleId", label: "Soundboard" },
};
const BAN_FEATURES = [
  { name: "TTS", value: "tts" },
  { name: "Soundboard", value: "soundboard" },
];

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

const data = new SlashCommandBuilder()
  .setName("settings")
  .setDescription("Server settings for the bot")
  .setContexts(InteractionContextType.Guild)
  // Visible to everyone so the bot's owners can use it on any server; who may
  // actually use it is checked below
  .addSubcommand((sub) => sub.setName("show").setDescription("Show this server's settings"))
  .addSubcommand((sub) =>
    sub
      .setName("role")
      .setDescription("Set the role a feature needs (leave the role empty to allow everyone)")
      .addStringOption((opt) =>
        opt
          .setName("feature")
          .setDescription("Which feature")
          .setRequired(true)
          .addChoices(
            { name: "TTS: needed to use text-to-speech", value: "tts" },
            { name: "Soundboard: needed to play and upload sounds", value: "soundboard" },
          ),
      )
      .addRoleOption((opt) => opt.setName("role").setDescription("The role (empty = clear it)")),
  )
  .addSubcommand((sub) =>
    sub
      .setName("autojoin")
      .setDescription("Join voice when someone does, even without an entrance sound")
      .addBooleanOption((opt) => opt.setName("enabled").setDescription("On or off").setRequired(true)),
  )
  .addSubcommand((sub) =>
    sub
      .setName("movie-location")
      .setDescription("The location shown on movie night events")
      .addStringOption((opt) =>
        opt.setName("location").setDescription("e.g. a channel name (empty = default)").setMaxLength(100),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("timezone")
      .setDescription("The time zone for scheduled sounds, /stats and /wrapped")
      .addStringOption((opt) =>
        opt
          .setName("zone")
          .setDescription("e.g. Europe/Copenhagen (empty = the bot's default)")
          .setAutocomplete(true)
          .setMaxLength(64),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("ban")
      .setDescription("Stop someone from using a feature (admins included)")
      .addUserOption((opt) => opt.setName("user").setDescription("Who").setRequired(true))
      .addStringOption((opt) =>
        opt.setName("feature").setDescription("Which feature").setRequired(true).addChoices(...BAN_FEATURES),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("unban")
      .setDescription("Let someone use a feature again")
      .addUserOption((opt) => opt.setName("user").setDescription("Who").setRequired(true))
      .addStringOption((opt) =>
        opt.setName("feature").setDescription("Which feature").setRequired(true).addChoices(...BAN_FEATURES),
      ),
  );

function showSettings(interaction) {
  const settings = getSettings(interaction.guildId);
  const role = (id) => (id ? `<@&${id}>` : "everyone");
  const bans = listBans(interaction.guildId);
  const embed = new EmbedBuilder()
    .setTitle("⚙️ Bot settings")
    .addFields(
      { name: "TTS role", value: role(settings.ttsRoleId), inline: true },
      { name: "Soundboard role", value: role(settings.soundboardRoleId), inline: true },
      { name: "Auto-join voice", value: settings.autoJoin ? "on" : "off", inline: true },
      { name: "Movie night location", value: settings.movieLocation || "Movie Night (default)", inline: true },
      {
        name: "Time zone",
        value: settings.timezone || `${defaultTimezone} (default)`,
        inline: true,
      },
      {
        name: "Bans",
        value: bans.length ? bans.map((b) => `<@${b.userId}>: ${b.feature}`).join("\n").slice(0, 1024) : "none",
      },
    )
    .setFooter({ text: "Admins can always use TTS and the soundboard, unless banned." });
  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

module.exports = {
  data,
  async autocomplete(interaction) {
    const q = interaction.options.getFocused().toLowerCase().replace(/\s+/g, "_");
    await interaction.respond(
      TIME_ZONES.filter((z) => z.toLowerCase().includes(q))
        .slice(0, 25)
        .map((z) => ({ name: z, value: z })),
    );
  },
  async execute(interaction) {
    const guildId = interaction.guildId;
    if (!hasPermission(interaction.member, PermissionFlagsBits.ManageGuild) && !isBotOwner(interaction.user.id)) {
      return interaction.reply(ephemeral("You need the **Manage Server** permission to change the bot's settings."));
    }
    switch (interaction.options.getSubcommand()) {
      case "show":
        return showSettings(interaction);

      case "role": {
        const { key, label } = ROLE_SETTINGS[interaction.options.getString("feature")];
        const role = interaction.options.getRole("role");
        if (role?.id === guildId) return interaction.reply(ephemeral("Leave the role empty instead of @everyone."));
        updateSettings(guildId, { [key]: role?.id ?? null });
        return interaction.reply(
          ephemeral(role ? `✅ ${label} now needs ${role}.` : `✅ Everyone can use ${label} now.`),
        );
      }

      case "autojoin": {
        const enabled = interaction.options.getBoolean("enabled");
        updateSettings(guildId, { autoJoin: enabled });
        return interaction.reply(
          ephemeral(
            enabled
              ? "✅ I'll join voice when someone does."
              : "✅ I'll only join voice to play something (and leave when alone).",
          ),
        );
      }

      case "movie-location": {
        const location = interaction.options.getString("location")?.trim() || null;
        updateSettings(guildId, { movieLocation: location });
        return interaction.reply(ephemeral(`✅ Movie night location: **${location || "Movie Night"}**`));
      }

      case "timezone": {
        const zone = interaction.options.getString("zone")?.trim() || null;
        if (zone && !isValidTimeZone(zone)) {
          return interaction.reply(ephemeral(`"${zone}" isn't a time zone. Pick one from the list, e.g. Europe/Copenhagen.`));
        }
        updateSettings(guildId, { timezone: zone });
        const now = localParts(Date.now(), getTimezone(guildId)).time;
        return interaction.reply(ephemeral(`✅ Time zone: **${getTimezone(guildId)}** (it's ${now} there now).`));
      }

      case "ban":
      case "unban": {
        const user = interaction.options.getUser("user");
        const feature = interaction.options.getString("feature");
        const label = BAN_FEATURES.find((f) => f.value === feature).name;
        if (interaction.options.getSubcommand() === "ban") {
          if (user.bot) return interaction.reply(ephemeral("Bots can't use the bot anyway."));
          return interaction.reply(
            ephemeral(ban(guildId, user.id, feature) ? `✅ ${user} can't use ${label} anymore.` : `${user} was already banned from ${label}.`),
          );
        }
        return interaction.reply(
          ephemeral(unban(guildId, user.id, feature) ? `✅ ${user} can use ${label} again.` : `${user} wasn't banned from ${label}.`),
        );
      }
    }
  },
};
