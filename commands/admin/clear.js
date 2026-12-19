const {
  SlashCommandBuilder,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  InteractionContextType,
} = require("discord.js");

const MINUTE = 60_000;
const TIMEFRAMES = [
  { name: "Last 15 minutes", value: 15 },
  { name: "Last hour", value: 60 },
  { name: "Last 6 hours", value: 6 * 60 },
  { name: "Last 24 hours", value: 24 * 60 },
  { name: "Last 7 days", value: 7 * 24 * 60 },
  { name: "Last 14 days", value: 14 * 24 * 60 },
];
const DEFAULT_MINUTES = 60;
// Discord only bulk-deletes messages younger than 14 days
const BULK_MAX_AGE_MS = 14 * 24 * 60 * MINUTE - MINUTE;
// Stop scanning after this many messages so a huge channel can't stall the bot
const MAX_SCAN = 5000;

module.exports = {
  data: new SlashCommandBuilder()
    .setName("clear")
    .setDescription("Delete the bot's command messages in a channel")
    .setContexts(InteractionContextType.Guild)
    // Only for members who can delete messages (admins can change this per server)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addChannelOption((option) =>
      option
        .setName("channel")
        .setDescription("Channel to clear (defaults to this one)")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.PublicThread, ChannelType.PrivateThread),
    )
    .addIntegerOption((option) =>
      option
        .setName("timeframe")
        .setDescription("How far back to delete (defaults to the last hour)")
        .addChoices(...TIMEFRAMES),
    ),

  async execute(interaction) {
    const channel = interaction.options.getChannel("channel") ?? interaction.channel;
    const minutes = interaction.options.getInteger("timeframe") ?? DEFAULT_MINUTES;
    const label = TIMEFRAMES.find((t) => t.value === minutes)?.name.toLowerCase() ?? "last hour";

    // Only clear channels the user can actually see
    if (!channel?.permissionsFor(interaction.user)?.has(PermissionFlagsBits.ViewChannel)) {
      return interaction.reply({ content: "You can't see that channel.", flags: MessageFlags.Ephemeral });
    }
    const botPerms = channel.permissionsFor(interaction.client.user);
    if (!botPerms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages])) {
      return interaction.reply({
        content: `I need **View Channel**, **Read Message History** and **Manage Messages** in ${channel} to do that.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const cutoff = Date.now() - minutes * MINUTE;
    const mine = [];
    let before;
    let scanned = 0;
    try {
      while (scanned < MAX_SCAN) {
        const batch = await channel.messages.fetch({ limit: 100, ...(before && { before }) });
        if (batch.size === 0) break;
        scanned += batch.size;
        let reachedCutoff = false;
        for (const msg of batch.values()) {
          if (msg.createdTimestamp < cutoff) {
            reachedCutoff = true;
            break;
          }
          // Everything the bot posted: replies to /commands, soundboard panels, TTS transcripts...
          if (msg.author.id === interaction.client.user.id) mine.push(msg);
        }
        if (reachedCutoff) break;
        before = batch.last().id;
      }

      let deleted = 0;
      for (let i = 0; i < mine.length; i += 100) {
        const chunk = mine.slice(i, i + 100).filter((m) => Date.now() - m.createdTimestamp < BULK_MAX_AGE_MS);
        if (chunk.length === 1) {
          await chunk[0].delete();
          deleted += 1;
        } else if (chunk.length > 1) {
          const result = await channel.bulkDelete(chunk, true);
          deleted += result.size;
        }
      }

      const note = scanned >= MAX_SCAN ? ` (stopped after scanning ${MAX_SCAN} messages)` : "";
      await interaction.editReply(
        deleted === 0
          ? `No bot messages in ${channel} from the ${label}.`
          : `Deleted ${deleted} bot message${deleted === 1 ? "" : "s"} in ${channel} from the ${label}${note}.`,
      );
    } catch (error) {
      console.error("Error clearing messages:", error);
      await interaction.editReply("Something went wrong while deleting the messages.");
    }
  },
};
